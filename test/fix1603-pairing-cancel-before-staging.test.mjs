// fix1603-pairing-cancel-before-staging.test.mjs — batch 3.0.32 item 35
// HB-677 addendum 4: a cancel reentering from host getCreds()
// only set a flag the request never re-read before staging and
// querying — the companion-hello left for a request already
// pronounced dead (the verdict was pairing-cancelled, but the
// wire action had happened). A dispose reentering the same way
// leaked the query after disposal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const hasCode = (code) => (err) => err && err.code === code
const REF = Buffer.from('ref-test-01', 'utf8')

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

const makeHarness = (onGetCreds) => {
	let current = baseCreds()
	let queryCalls = 0
	const timers = new Map()
	let timerSeq = 0
	let manager
	manager = new PairingCodeManager({
		port: {
			query: async () => {
				queryCalls += 1
				return helloResponse()
			},
			sendNode: () => {}
		},
		host: {
			getCreds: () => {
				onGetCreds?.(manager)
				return current
			},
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
		get queryCalls() {
			return queryCalls
		},
		get creds() {
			return current
		}
	}
}

test('HB-677 add. 4: a cancel reentering from getCreds stops the query', async () => {
	let cancelled = false
	const harness = makeHarness((manager) => {
		if (!cancelled) {
			cancelled = true
			void manager.cancelPairingCode()
		}
	})
	await assert.rejects(() => harness.manager.requestPairingCode('6281234567890', 'ABCD2345'), hasCode('session/pairing-cancelled'))
	assert.equal(harness.queryCalls, 0, 'no companion-hello leaves for a cancelled request')
	assert.equal(harness.creds.pairingCode, undefined, 'nothing stays staged')
	await harness.manager.dispose()
})

test('HB-677 add. 4: a dispose reentering from getCreds stops the query', async () => {
	let disposing
	const harness = makeHarness((manager) => {
		if (!disposing) {
			disposing = manager.dispose()
		}
	})
	await assert.rejects(() => harness.manager.requestPairingCode('6281234567890', 'ABCD2345'), hasCode('session/client-closed'))
	assert.equal(harness.queryCalls, 0, 'no companion-hello leaves after dispose')
	await disposing
})

test('HB-677 add. 4: an uncancelled request still queries and resolves', async () => {
	const harness = makeHarness(undefined)
	const code = await harness.manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code, 'ABCD2345')
	assert.equal(harness.queryCalls, 1)
	await harness.manager.dispose()
})
