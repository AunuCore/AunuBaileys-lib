// fix1849 (HB-1015 addendum 49): saveCredsBounded discarded
// the host save ack, so a saveCreds answering false/null
// resolved the pairing code over an empty store — a restart
// in the pending window lost the pairing with no error. A
// false/null ack now fails the save
// (session/creds-save-failed) into the rollback path; a
// void ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')

const makeHarness = (saveCreds) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
			}),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds,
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
	return manager
}

for (const ack of [false, null]) {
	test(`fix1849: a saveCreds ack of ${String(ack)} refuses creds-save-failed with no pending code`, async () => {
		const manager = makeHarness(async () => ack)
		await assert.rejects(
			manager.requestPairingCode('6281234567890', 'ABCD2345'),
			(err) => err.code === 'session/creds-save-failed'
		)
		assert.equal(manager.pendingCode, undefined, 'no pending pairing over an unwritten store')
		await manager.dispose()
	})
}

test('fix1849 control: a storing saveCreds with a void ack issues the code', async () => {
	let stored
	const manager = makeHarness(async (creds) => {
		stored = creds
	})
	const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code.length, 8)
	assert.ok(stored, 'the provisional credentials were handed to the store')
	await manager.dispose()
})
