// fix332-fix1612 — batch 3.0.32 item 44 (HB-721 addendum 12,
// run-3073): the pending pairing's monotonic stamp was captured
// after the provisional save and its expiry timer armed with the
// full timeout, so a slow save stretched the local pending
// window past the server ref window that opened at issuance.
// The stamp is now captured with generatedAt and the timer arms
// with the remaining time.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const baseCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
}

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

const makeHarness = (saveDelayMs) => {
	let current = baseCreds()
	const armed = []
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
			saveCreds: async () => {
				if (saveDelayMs > 0) {
					await sleep(saveDelayMs)
				}
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		now: () => 1_000_000,
		setTimer: (fn, ms) => {
			armed.push(ms)
			return armed.length
		},
		clearTimer: () => {}
	})
	return { manager, armed }
}

// The expiry arm is the last timer the request arms before it
// resolves (query and save bounds arm earlier).
const expiryArm = (armed) => armed.at(-1)

test('fix1612: a slow save shortens the armed expiry by the save duration', async () => {
	const { manager, armed } = makeHarness(1200)
	await manager.requestPairingCode('6281234567890', 'ABCD2345')
	const expiryArmed = expiryArm(armed)
	assert.ok(expiryArmed < 59_500, `expiry armed with the remaining window, got ${expiryArmed}ms of 60000ms`)
	assert.ok(expiryArmed > 57_000, `expiry still armed near the remaining window, got ${expiryArmed}ms`)
	await manager.dispose()
})

test('fix1612: a prompt save arms close to the full timeout', async () => {
	const { manager, armed } = makeHarness(0)
	await manager.requestPairingCode('6281234567890', 'ABCD2345')
	const expiryArmed = expiryArm(armed)
	assert.ok(expiryArmed > 59_500 && expiryArmed <= 60_000, `prompt save arms ~the full window, got ${expiryArmed}ms`)
	await manager.dispose()
})
