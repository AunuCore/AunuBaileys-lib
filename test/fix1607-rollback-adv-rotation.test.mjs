// fix1607-rollback-adv-rotation.test.mjs — batch 3.0.32 item 39
// HB-1050 addendum 5: rollback kept a live advSecretKey only
// when the snapshot had none (the mint facet). When the
// snapshot carried adv A and the live set rotated to B while
// the code was pending, rollback restored A verbatim and
// discarded the rotated identity secret.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const ADV_A = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 1) % 251))
const ADV_B = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 11 + 3) % 251))

const baseCreds = (advSecretKey) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42,
		...(advSecretKey !== undefined ? { advSecretKey } : {})
	})
}

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

const makeHarness = (startCreds) => {
	let current = startCreds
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
	return {
		manager,
		get creds() {
			return current
		}
	}
}

test('HB-1050 add. 5: rollback keeps a rotated live adv secret', async () => {
	const harness = makeHarness(baseCreds(ADV_A))
	await harness.manager.requestPairingCode('6281234567890', 'ABCD2345')
	// The QR channel rotated the adv secret while the code pended.
	harness.creds.advSecretKey = Buffer.from(ADV_B)
	assert.equal(await harness.manager.cancelPairingCode(), true)
	assert.deepEqual([...harness.creds.advSecretKey], [...ADV_B], 'the rotated secret rides the restore')
	assert.equal(harness.creds.pairingCode, undefined)
	await harness.manager.dispose()
})

test('HB-1050 add. 5: rollback keeps a minted live adv secret (add. 4 facet)', async () => {
	const harness = makeHarness(baseCreds(undefined))
	await harness.manager.requestPairingCode('6281234567890', 'ABCD2345')
	harness.creds.advSecretKey = Buffer.from(ADV_B)
	assert.equal(await harness.manager.cancelPairingCode(), true)
	assert.deepEqual([...harness.creds.advSecretKey], [...ADV_B])
	await harness.manager.dispose()
})

test('HB-1050 add. 5: an unrotated adv restores as the snapshot value', async () => {
	const harness = makeHarness(baseCreds(ADV_A))
	await harness.manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(await harness.manager.cancelPairingCode(), true)
	assert.deepEqual([...harness.creds.advSecretKey], [...ADV_A])
	await harness.manager.dispose()
})
