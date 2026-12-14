// fix323-appstate-pairing-host-sync-throw.test.mjs —
// batch 3.0.23 item 78 (HB-676 addendum 103):
// PairingCodeManager called its creds host synchronously
// without a wrap — a throwing isRegistered escaped raw,
// and a setCreds failure at the withRef staging stranded
// the provisional credentials (no pending record, no
// expiry, no rollback). Host calls now take the
// structured pairing-host-failed verdict, and any
// failure after provisional staging rolls back.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const baseCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	})
}

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: new Uint8Array([7, 7, 7]) }] }
	]
})

const harness = (hostOverrides = {}) => {
	const store = new MemoryCredsStore()
	let current = baseCreds()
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
			saveCreds: async (creds) => {
				await store.save(creds)
			},
			isRegistered: () => false,
			...hostOverrides
		},
		timeoutMs: 60_000,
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
		},
		set creds(value) {
			current = value
		}
	}
}

test('HB-676 add.103: a throwing isRegistered surfaces structured, not raw', async () => {
	const h = harness({
		isRegistered: () => {
			throw new Error('host boom')
		}
	})
	await assert.rejects(() => h.manager.requestPairingCode('628123456789', 'ABCD1234'), hasCode('session/pairing-host-failed'))
	assert.equal(h.manager.hasPendingPairing, false)
})

test('HB-676 add.103: a throwing getCreds surfaces structured, not raw', async () => {
	const h = harness({
		getCreds: () => {
			throw new Error('host boom')
		}
	})
	await assert.rejects(() => h.manager.requestPairingCode('628123456789', 'ABCD1234'), hasCode('session/pairing-host-failed'))
})

test('HB-676 add.103: setCreds failing at the withRef staging rolls the provisional set back', async () => {
	let current
	const h = harness({
		setCreds: (creds) => {
			if (creds?.pairingCodeRef !== undefined) {
				throw new Error('setCreds boom')
			}
			current = creds
			h.creds = creds
		}
	})
	current = h.creds
	await assert.rejects(() => h.manager.requestPairingCode('628123456789', 'ABCD1234'), hasCode('session/pairing-host-failed'))
	assert.equal(h.manager.hasPendingPairing, false)
	assert.equal(current.pairingCode, undefined, 'no stranded provisional code')
	assert.equal(current.me, undefined, 'no stranded provisional me')
	assert.equal(current.pairingEphemeralKeyPair, undefined, 'no stranded provisional ephemeral')
})

test('HB-676 add.103: setCreds failing at the provisional staging also rolls back', async () => {
	let calls = 0
	const h = harness({
		setCreds: (creds) => {
			calls += 1
			if (calls === 1) {
				h.creds = creds
				throw new Error('setCreds boom')
			}
			h.creds = creds
		}
	})
	await assert.rejects(() => h.manager.requestPairingCode('628123456789', 'ABCD1234'), hasCode('session/pairing-host-failed'))
	assert.equal(h.manager.hasPendingPairing, false)
	assert.equal(h.creds.pairingCode, undefined)
})

test('HB-676 add.103 control: a healthy host completes the request', async () => {
	const h = harness()
	const code = await h.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(code, 'ABCD1234')
	assert.equal(h.manager.hasPendingPairing, true)
	await h.manager.dispose()
})
