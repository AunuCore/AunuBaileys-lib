// fix1604-linkcode-from-binding.test.mjs — batch 3.0.32 item 36
// HB-1032 addendum 5: the server binding in
// handleLinkCodeNotification rejected only a non-empty
// trimmed sender other than the server address, so `from: ' '`
// and `from: '@'` were read as the server and spent
// companion-finish attempts.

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

const primaryHello = (from) => ({
	tag: 'notification',
	attrs: from === undefined ? {} : { from },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'primary_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

const makePendingHarness = async () => {
	let current = baseCreds()
	const sent = []
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: (node) => {
				sent.push(node)
			}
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
	await manager.requestPairingCode('6281234567890', 'ABCD2345')
	return { manager, sent }
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

test('HB-1032 add. 5: whitespace and bare-@ senders do not start a finish', async () => {
	for (const from of [' ', '@', '  s.whatsapp.net', 's.whatsapp.net ', '6281234567890@s.whatsapp.net']) {
		const { manager, sent } = await makePendingHarness()
		assert.equal(manager.handleLinkCodeNotification(primaryHello(from)), false, JSON.stringify(from))
		await flush()
		assert.equal(sent.length, 0, JSON.stringify(from))
		await manager.dispose()
	}
})

test('HB-1032 add. 5: the recorded server spellings still start a finish', async () => {
	for (const from of [undefined, '', 's.whatsapp.net', '@s.whatsapp.net']) {
		const { manager, sent } = await makePendingHarness()
		assert.equal(manager.handleLinkCodeNotification(primaryHello(from)), true, JSON.stringify(from))
		await flush()
		assert.equal(sent.length, 1, JSON.stringify(from))
		await manager.dispose()
	}
})
