// fix325-coord4-save-aliasing.test.mjs — batch 3.0.25
// COORD4 item 306 (HB-948 addendum 8).
//
// saveCredsBounded handed its canonical snapshot object
// itself to host.saveCreds. A store retaining and
// mutating that argument rewrote the very object the
// late-save repair compares against live credentials, so
// the repair read false equality and skipped, leaving
// the store diverged. The host receives a copy; the
// canonical snapshot stays manager-owned.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const genuineIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const ID_PUB = Buffer.from(genuineIdentity.publicKey.slice(1)).toString('base64')
const ID_PRIV = Buffer.from(genuineIdentity.privateKey).toString('base64')
const NOISE_PUB = Buffer.from(genuineNoise.publicKey.slice(1)).toString('base64')
const NOISE_PRIV = Buffer.from(genuineNoise.privateKey).toString('base64')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01', 'utf8') }] }]
})

test('item 306 / HB-948 add. 8: a host mutating its save argument cannot fool the late-save repair', async () => {
	let current = normalizeCredentials({
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42
	})
	const retained = []
	let stored
	let saveCalls = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: (creds) => {
				retained.push(creds)
				// The store serializes at call time, then lands
				// late — the provisional save loses its race.
				const serialized = snapshotCredentials(creds)
				saveCalls += 1
				const delay = saveCalls === 1 ? 180 : 0
				return new Promise((resolve) => {
					setTimeout(() => {
						stored = serialized
						resolve()
					}, delay)
				})
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 40
	})
	await assert.rejects(() => manager.requestPairingCode('628123456789', 'ABCD1234'))
	// The rollback restored live credentials. The host now
	// mutates the retained provisional-save argument until
	// it reads exactly like the restored live set.
	const provisionalArg = retained[0]
	assert.ok(provisionalArg, 'the provisional save reached the host')
	provisionalArg.me = undefined
	provisionalArg.pairingCode = undefined
	provisionalArg.pairingEphemeralKeyPair = undefined
	provisionalArg.pairingCodeRef = undefined
	provisionalArg.pairingCodeGeneratedAt = undefined
	// The late provisional save lands over the rollback,
	// and the repair must converge the store back to live.
	await sleep(500)
	assert.equal(stored?.pairingCode, undefined, 'the repair re-persisted live credentials over the late provisional save')
	assert.equal(stored?.me, undefined)
	await manager.dispose()
})
