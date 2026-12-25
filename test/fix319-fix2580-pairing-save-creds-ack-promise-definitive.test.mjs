// fix2580 (HB-1015 addendum 168): a lawful ack inside a
// host.saveCreds Promise carrying a definitive refusal
// field on the Promise object itself read as durable, so
// a code issued over provisional credentials the store
// stated it failed to write — the settled ack was judged
// (fix2102), the carrier was not. It now refuses
// creds-save-failed, like the error-only ack already
// did. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

// firstSaveAck is what the provisional save answers; the
// rollback save that follows answers lawfully.
const makeHarness = (firstSaveAck) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let saves = 0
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
			saveCreds: () => {
				saves += 1
				return saves === 1 ? firstSaveAck() : undefined
			},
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
	return { manager, saves: () => saves }
}

for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
	test(`fix2580: a definitive saveCreds ack Promise (${JSON.stringify(extra)}) refuses creds-save-failed`, async () => {
		const { manager, saves } = makeHarness(() => definitive(undefined, extra))
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/creds-save-failed')
		assert.equal(manager.pendingCode, undefined)
		assert.equal(saves(), 2, 'the provisional save and its rollback save')
		await manager.dispose()
	})
}

test('fix2580 contrast: an error-only saveCreds ack refuses creds-save-failed', async () => {
	const { manager, saves } = makeHarness(async () => ({ error: 'refused' }))
	await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/creds-save-failed')
	assert.equal(manager.pendingCode, undefined)
	assert.equal(saves(), 2)
	await manager.dispose()
})

test('fix2580 control: a saveCreds ack Promise with empty error spellings issues the code', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { manager, saves } = makeHarness(() => definitive(undefined, extra))
		const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(code.length, 8)
		assert.notEqual(manager.pendingCode, undefined)
		assert.equal(saves(), 1)
		await manager.dispose()
	}
})
