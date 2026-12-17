// fix326-b8-saves-inflight-cap.test.mjs — HB-948
// addendum 9 (batch 3.0.26 item 169): savesInFlight
// retained every never-settling save forever, each
// holding its full credentials snapshot in the repair
// closure — repeated requests against a dead store grew
// the set without bound and dispose() paid one save
// budget per retained save. Retention is now capped at
// the newest tracked saves; older ones release their
// snapshot. Fails when the fix is neutralized
// (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const PAIR_A = generateX25519KeyPair()
const PAIR_B = generateX25519KeyPair()
const baseCreds = () =>
	normalizeCredentials({
		identityKey: { public: PAIR_A.publicKey, private: PAIR_A.privateKey },
		noiseKey: { public: PAIR_B.publicKey, private: PAIR_B.privateKey },
		registrationId: 42
	})

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
		}
	]
})


// The manager's save-timeout timers are unref'd; keep the event loop alive
// with a ref'd interval so CI does not drain before they fire.
const keepAlive = () => {
	const timer = setInterval(() => {}, 25)
	return () => clearInterval(timer)
}

test('HB-948 add.9: never-settling saves stay bounded under repair tracking', async () => {
	const stopKeepAlive = keepAlive()
	try {
	let current = baseCreds()
	let saveCalls = 0
	const manager = new PairingCodeManager({
		port: { query: async () => helloResponse(), sendNode: () => {} },
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {
				saveCalls += 1
				await new Promise(() => {})
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 40
	})
	for (let attempt = 0; attempt < 8; attempt += 1) {
		await assert.rejects(manager.requestPairingCode('6281234567890'))
	}

	assert.ok(saveCalls >= 12, `expected many saves against the dead store, saw ${saveCalls}`)
	assert.ok(
		manager.savesInFlight.size <= 8,
		`tracked saves must stay capped, saw ${manager.savesInFlight.size}`
	)
	const startedAt = Date.now()
	await manager.dispose()
	const disposeMs = Date.now() - startedAt
	assert.ok(disposeMs < 700, `dispose paid ${disposeMs}ms of per-save budgets`)
	} finally {
		stopKeepAlive()
	}
})

test('HB-948 add.9 control: settling saves leave nothing tracked', async () => {
	const stopKeepAlive = keepAlive()
	try {
	let current = baseCreds()
	const manager = new PairingCodeManager({
		port: { query: async () => helloResponse(), sendNode: () => {} },
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 40
	})
	await manager.requestPairingCode('6281234567890')
	assert.equal(manager.savesInFlight.size, 0)
	await manager.dispose()
	} finally {
		stopKeepAlive()
	}
})
