// fix1609-intervened-double-read.test.mjs — batch 3.0.32 item 41
// HB-819 addendum 4: registrationIntervened read pairingCode
// twice — once for the staged-code comparison and again
// inside the marker probe. A getter flipping its answer
// ('ZZZZZZZZ', then the staged 'ABCD2345') made a genuine
// intervening registration read as the staged set, and the
// rollback overwrote it.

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

const flippingRegistered = () => {
	const creds = baseCreds()
	creds.me = { id: '6281234567890@s.whatsapp.net', name: 'Rig User' }
	let reads = 0
	Object.defineProperty(creds, 'pairingCode', {
		get() {
			reads += 1
			return reads === 1 ? 'ZZZZZZZZ' : 'ABCD2345'
		},
		configurable: true
	})
	return creds
}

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

test('HB-819 add. 4: a flipping pairingCode getter cannot hide an intervention', async () => {
	const foreign = flippingRegistered()
	const harness = makeHarness((set) => set(foreign))
	await assert.rejects(
		() => harness.manager.requestPairingCode('6281234567890', 'ABCD2345'),
		(err) => err.code === 'session/pairing-conflict'
	)
	assert.equal(harness.creds, foreign, 'the foreign registered set is not rolled over')
	await harness.manager.dispose()
})

test('HB-819 add. 4: the intact staged set still reads as no intervention', async () => {
	const harness = makeHarness(() => {})
	const code = await harness.manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code, 'ABCD2345')
	assert.equal(harness.creds.pairingCode, 'ABCD2345')
	await harness.manager.dispose()
})
