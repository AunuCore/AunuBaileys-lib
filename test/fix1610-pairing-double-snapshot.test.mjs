// fix1610-pairing-double-snapshot.test.mjs — batch 3.0.32 item 42
// HB-1004 addendum 375: performRequestPairingCode snapshot the
// host base twice — once for rollback, once for the
// provisional set. An identityKey getter flipping its pair
// between the reads staged identity B while rollback restored
// A, swapping the identity mid-request.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const flippingBase = () => {
	const pairA = generateX25519KeyPair()
	const pairB = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const base = normalizeCredentials({
		identityKey: { public: pairA.publicKey, private: pairA.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let reads = 0
	Object.defineProperty(base, 'identityKey', {
		get() {
			reads += 1
			return reads === 1
				? { publicKey: pairA.publicKey, privateKey: pairA.privateKey }
				: { publicKey: pairB.publicKey, privateKey: pairB.privateKey }
		},
		configurable: true
	})
	return { base, pairA, pairB }
}

test('HB-1004 add. 375: the provisional set derives from the rollback snapshot', async () => {
	const { base, pairA } = flippingBase()
	let current = base
	const staged = []
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => {
				throw new Error('rig query failure')
			},
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				staged.push(creds)
				current = creds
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
	await assert.rejects(() => manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-query-failed')
	const provisional = staged.find((creds) => creds?.pairingCode === 'ABCD2345')
	assert.ok(provisional, 'the provisional set was staged')
	assert.deepEqual([...provisional.identityKey.publicKey], [...pairA.publicKey], 'staged identity is the snapshot identity (A), not the flipped second read (B)')
	assert.deepEqual([...current.identityKey.publicKey], [...pairA.publicKey], 'rollback restored the same identity A')
	await manager.dispose()
})
