// fix1498 — HB-1004 addendum 353: a present-but-
// non-function onCodeIssuanceRefused hook was silently
// dropped by the constructor's isLiveFunction snapshot
// while its sibling hooks refused structured — every
// definitive server refusal then kept the gate's
// budget charge (charge=1 refund=0). The hook now
// takes the same bad-pairing-code-options verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, normalizeCredentials, PairingCodeManager } from '../dist/esm/kernel/session/index.js'

const pair = () => {
	const kp = generateX25519KeyPair()
	return { public: kp.publicKey.toString('base64'), private: kp.privateKey.toString('base64') }
}
const baseCreds = () => normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: 42 })
const helloRefusal = () => ({
	tag: 'iq',
	attrs: { type: 'error' },
	content: [{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit' }, content: [] }]
})
const mkManager = (refusedHook) => {
	let current = baseCreds()
	const calls = { charge: 0, refund: 0 }
	const timers = new Map()
	let seq = 0
	const manager = new PairingCodeManager({
		port: { query: async () => helloRefusal(), sendNode: () => {} },
		host: {
			getCreds: () => current,
			setCreds: (c) => {
				current = c
			},
			saveCreds: async () => {},
			isRegistered: () => false,
			onCodeIssuing: () => {
				calls.charge += 1
			},
			onCodeIssuanceRefused: refusedHook === 'fn' ? () => { calls.refund += 1 } : refusedHook
		},
		timeoutMs: 60000,
		setTimer: (fn, ms) => {
			const id = ++seq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return { manager, calls }
}

test('non-function refund hook refuses construction structured', () => {
	assert.throws(() => mkManager('refund-please'), (err) => err?.code === 'session/bad-pairing-code-options')
	assert.throws(() => mkManager(null), (err) => err?.code === 'session/bad-pairing-code-options')
})

test('function refund hook still receives the refusal refund', async () => {
	const { manager, calls } = mkManager('fn')
	await assert.rejects(() => manager.requestPairingCode('628123456789'), (err) => err?.code === 'session/rate-limited')
	assert.equal(calls.charge, 1)
	assert.equal(calls.refund, 1)
	await manager.dispose()
})

test('absent refund hook still constructs', async () => {
	const { manager } = mkManager(undefined)
	await manager.dispose()
})
