// fix2579 (HB-1015 addendum 167): a lawful result node
// with a ref inside a port.query Promise carrying a
// definitive refusal field on the Promise object itself
// issued a pairing code — the settled node was judged
// (fix2170), the carrier was not. It now takes the
// pairing-no-ref verdict the error-only answer already
// took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const resultNode = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

const makeHarness = (query) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let refunds = 0
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query,
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {},
			isRegistered: () => false,
			onCodeIssuanceRefused: () => {
				refunds += 1
			}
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
	return { manager, current: () => current, refunds: () => refunds }
}

for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
	test(`fix2579: a definitive query Promise (${JSON.stringify(extra)}) refuses pairing-no-ref, nothing pending`, async () => {
		const { manager, current, refunds } = makeHarness(() => definitive(resultNode(), extra))
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-no-ref')
		assert.equal(manager.pendingCode, undefined)
		assert.equal(current().pairingCodeRef, undefined, 'the ref was not persisted')
		assert.equal(refunds(), 1, 'the issuance charge refunded')
		await manager.dispose()
	})
}

test('fix2579 contrast: an error-only query answer refuses pairing-no-ref', async () => {
	const { manager, refunds } = makeHarness(async () => ({ error: 'refused' }))
	await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-no-ref')
	assert.equal(manager.pendingCode, undefined)
	assert.equal(refunds(), 1)
	await manager.dispose()
})

test('fix2579 control: a query Promise with empty error spellings issues the code', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { manager } = makeHarness(() => definitive(resultNode(), extra))
		const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(code.length, 8)
		assert.notEqual(manager.pendingCode, undefined)
		await manager.dispose()
	}
})
