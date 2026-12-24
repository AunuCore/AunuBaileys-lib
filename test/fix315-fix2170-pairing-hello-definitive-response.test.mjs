// fix2170 (HB-1015 addendum 117): a lawful companion-hello
// result node carrying a definitive refusal record
// (acknowledged:false or a non-empty error), and an iq
// declaring attrs.type error with no code/text, still
// issued a pairing code bound to the ref they carried.
// Both now take the classified node-error rollback/refund
// path; no pending pairing is born and no ref persists.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')

const resultNode = (extra = {}, attrs = { type: 'result' }) => ({
	tag: 'iq',
	attrs,
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: REF }]
		}
	],
	...extra
})

const makeHarness = (response) => {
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
			query: async () => response,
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

test('fix2170 control: a lawful result node issues the code and persists the ref', async () => {
	const { manager, current, refunds } = makeHarness(resultNode({ acknowledged: true, error: '' }))
	const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code.length, 8)
	assert.notEqual(manager.pendingCode, undefined)
	assert.deepEqual(Buffer.from(current().pairingCodeRef), REF)
	assert.equal(refunds(), 0)
	await manager.dispose()
})

for (const [label, response, expectedCode] of [
	['result+error', resultNode({ error: 'server refused' }), 'session/node-error'],
	['result+acknowledged-false', resultNode({ acknowledged: false }), 'session/node-error'],
	['iq type error with ref, no code/text', resultNode({}, { type: 'error' }), 'session/node-error'],
	['error-only contrast', { error: 'server refused' }, 'session/pairing-no-ref']
]) {
	test(`fix2170: ${label} refuses with rollback and refund`, async () => {
		const { manager, current, refunds } = makeHarness(response)
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === expectedCode)
		assert.equal(manager.pendingCode, undefined)
		assert.equal(current().pairingCodeRef, undefined, 'the ref was not persisted')
		assert.equal(refunds(), 1, 'the issuance charge refunded')
		await manager.dispose()
	})
}
