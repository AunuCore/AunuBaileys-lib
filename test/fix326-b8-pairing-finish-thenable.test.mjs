// fix326-b8-pairing-finish-thenable.test.mjs — HB-676
// addendum 154 (batch 3.0.26 item 167): the companion-finish
// flight discarded port.sendNode's result — an async host
// port whose sendNode rejected orphaned that rejection
// (Node's default unhandledRejection crash) instead of
// reaching the flight's own catch. The send result is now
// adopted into the flight. Fails when the fix is
// neutralized (toggle-verified).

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

const primaryHello = () => ({
	tag: 'notification',
	attrs: {},
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'primary_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
		}
	]
})

const makeManager = (sendNode) => {
	let current = baseCreds()
	const manager = new PairingCodeManager({
		port: { query: async () => helloResponse(), sendNode },
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 60
	})
	return manager
}

test('HB-676 add.154: an async sendNode rejection is adopted, never orphaned', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		let sends = 0
		const manager = makeManager(async () => {
			sends += 1
			throw new Error('async send boom')
		})
		await manager.requestPairingCode('6281234567890')
		assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
		await sleep(80)
		assert.equal(sends, 1)
		assert.equal(unhandled, 0)
		// The flight settled through its catch, so a
		// retrigger starts a fresh finish attempt.
		assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
		await sleep(80)
		assert.equal(sends, 2)
		assert.equal(unhandled, 0)
		await manager.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-676 add.154 control: a synchronous sendNode still finishes cleanly', async () => {
	let sends = 0
	const manager = makeManager(() => {
		sends += 1
	})
	await manager.requestPairingCode('6281234567890')
	assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
	await sleep(40)
	assert.equal(sends, 1)
	await manager.dispose()
})
