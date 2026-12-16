// fix325-coord4-rollback-setcreds.test.mjs — batch 3.0.25
// COORD4 item 309 (HB-676 addendum 137).
//
// A host setCreds throwing during rollback escaped
// rollbackTo: dispose rejected before draining in-flight
// saves (a late save then overwrote a successor) and
// expiry stranded the provisional set with no timer.
// Rollback absorbs the setCreds failure like a persist
// failure: the restore is retried, the snapshot is still
// persisted, and dispose drains.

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

const makeHarness = ({ timeoutMs = 60_000 } = {}) => {
	let current = normalizeCredentials({
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42
	})
	let stored
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				// The host refuses exactly the restore shape:
				// a set with no provisional pairing markers.
				if (creds !== undefined && creds.pairingCode === undefined) {
					throw new Error('host refuses the restore')
				}

				current = creds
			},
			saveCreds: async (creds) => {
				stored = snapshotCredentials(creds)
			},
			isRegistered: () => false
		},
		timeoutMs
	})
	return {
		manager,
		getStored: () => stored,
		getCurrent: () => current
	}
}

test('item 309 / HB-676 add. 137: cancel absorbs a throwing restore setCreds and still persists the snapshot', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(harness.getStored()?.pairingCode, 'ABCD1234', 'the provisional set persisted')
	const cancelled = await harness.manager.cancelPairingCode()
	assert.equal(cancelled, true, 'cancel settles instead of rejecting with the host failure')
	assert.equal(harness.getStored()?.pairingCode, undefined, 'the snapshot reached the store despite the refused in-memory restore')
	assert.equal(harness.manager.pendingCode, undefined)
})

test('item 309 / HB-676 add. 137: expiry persists the snapshot even when the restore setCreds throws', async () => {
	// The pairing timeout floors at 30 s, so expiry is
	// driven through injected manual timers.
	let current = normalizeCredentials({
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42
	})
	let stored
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				if (creds !== undefined && creds.pairingCode === undefined) {
					throw new Error('host refuses the restore')
				}

				current = creds
			},
			saveCreds: async (creds) => {
				stored = snapshotCredentials(creds)
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	await manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(stored?.pairingCode, 'ABCD1234')
	for (const [id, entry] of [...timers]) {
		timers.delete(id)
		entry.fn()
	}

	await sleep(50)
	assert.equal(manager.pendingCode, undefined, 'the pending state ended at expiry')
	assert.equal(stored?.pairingCode, undefined, 'expiry rollback persisted the snapshot')
})

test('item 309 / HB-676 add. 137: dispose resolves and drains despite a throwing restore setCreds', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	await harness.manager.dispose()
	assert.equal(harness.getStored()?.pairingCode, undefined, 'dispose landed the rollback save before returning')
})
