// fix326-b8-expire-pending-naive-host.test.mjs — HB-819
// addendum 2 (batch 3.0.26 item 168): expirePending
// trusted the host's bare isRegistered() answer — a naive
// host answering from `me !== undefined` saw the
// provisional me this request itself staged, expiry
// skipped the rollback, and provisional credentials
// stranded in memory and store for the life of the
// process. The skip-rollback gate now takes the
// staging-record evidence (registrationIntervened).
// Fails when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

test('HB-819 add.2: expiry rolls back provisional creds for a naive isRegistered host', async () => {
	let current = baseCreds()
	let stored
	const timers = []
	const manager = new PairingCodeManager({
		port: { query: async () => helloResponse(), sendNode: () => {} },
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				stored = creds
			},
			// The naive host: registered means a me exists —
			// including the provisional one this request
			// stages.
			isRegistered: () => current.me !== undefined
		},
		timeoutMs: 30_000,
		saveTimeoutMs: 60,
		setTimer: (fn, ms) => {
			const handle = { fn, ms, cleared: false }
			timers.push(handle)
			return handle
		},
		clearTimer: (handle) => {
			handle.cleared = true
		}
	})
	await manager.requestPairingCode('6281234567890')
	assert.ok(current.me !== undefined, 'the request stages a provisional me')
	// Fire the pending-expiry timer by hand. HB-721
	// addendum 12: it arms with the window remaining after
	// the provisional save, just under the 30 s timeout.
	const expiry = timers.find((timer) => timer.ms <= 30_000 && timer.ms > 29_000 && !timer.cleared)
	assert.ok(expiry !== undefined, 'a pending expiry timer is armed')
	expiry.fn()
	await sleep(80)
	assert.equal(current.me, undefined, 'expiry must roll the provisional me back')
	assert.equal(stored?.me, undefined, 'the store must not keep the provisional me')
	// And the manager accepts a fresh request instead of
	// refusing pairing-conflict forever.
	const code = await manager.requestPairingCode('6281234567890')
	assert.equal(code.length, 8)
	await manager.dispose()
})
