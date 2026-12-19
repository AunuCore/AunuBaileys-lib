// fix1608-intervened-me-null.test.mjs — batch 3.0.32 item 40
// HB-819 addendum 3: registrationIntervened judged `me` by
// `!== undefined`, so a garbage live set ({ me: null }) read
// as a foreign registration — the request refused with
// pairing-conflict and the staged provisional set was left
// stranded with no pending state and no expiry.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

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

const makeHarness = (swapDuringQuery) => {
	let current = baseCreds()
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => {
				swapDuringQuery((creds) => {
					current = creds
				})
				return helloResponse()
			},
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

test('HB-819 add. 3: a live set with me:null is not a registration intervention', async () => {
	const harness = makeHarness((set) => set({ me: null }))
	const code = await harness.manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code, 'ABCD2345')
	assert.equal(harness.creds.pairingCode, 'ABCD2345', 'the provisional set stands with its pending state')
	assert.ok(harness.creds.pairingCodeRef)
	await harness.manager.dispose()
})

test('HB-819 add. 3: garbage me shapes do not intervene; a genuine registered set does', async () => {
	for (const me of [null, 'x', 42, {}, { id: 42 }, { id: 'not-a-jid' }, { id: '0@s.whatsapp.net' }]) {
		const harness = makeHarness((set) => set({ me }))
		const code = await harness.manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(code, 'ABCD2345', JSON.stringify(me))
		await harness.manager.dispose()
	}

	const registered = baseCreds()
	registered.me = { id: '6281234567890@s.whatsapp.net', name: 'Rig User' }
	const harness = makeHarness((set) => set(registered))
	await assert.rejects(
		() => harness.manager.requestPairingCode('6281234567890', 'ABCD2345'),
		(err) => err.code === 'session/pairing-conflict'
	)
	assert.equal(harness.creds.me.id, '6281234567890@s.whatsapp.net', 'the registered set is not overwritten')
	await harness.manager.dispose()
})
