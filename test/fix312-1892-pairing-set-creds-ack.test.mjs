// fix1892 (HB-1015 addendum 62): hostSetCreds discarded the
// setCreds ack, so a host answering false/null issued the
// pairing code over host credentials that never took the
// provisional set. A false/null ack now takes the throw
// path (session/pairing-host-failed) so staging rolls back;
// a void ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')

const makeHarness = (setCredsAck) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let queries = 0
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => {
				queries += 1
				return {
					tag: 'iq',
					attrs: { type: 'result' },
					content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
				}
			},
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				if (setCredsAck !== undefined) return setCredsAck
				current = creds
				return undefined
			},
			saveCreds: async () => {},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		now: () => 1_000_000,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return { manager, queries: () => queries, current: () => current }
}

for (const ack of [false, null]) {
	test(`fix1892: a setCreds ack of ${String(ack)} refuses pairing-host-failed with no code`, async () => {
		const { manager, queries } = makeHarness(ack)
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-host-failed')
		assert.equal(manager.pendingCode, undefined, 'no pending pairing over refused host credentials')
		assert.equal(queries(), 0, 'the pairing query never runs')
		await manager.dispose()
	})
}

test('fix1892 control: a storing setCreds with a void ack issues the code', async () => {
	const { manager, current } = makeHarness(undefined)
	const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code.length, 8)
	assert.ok(current().pairingCode, 'the provisional pairing code landed on the host credentials')
	await manager.dispose()
})
