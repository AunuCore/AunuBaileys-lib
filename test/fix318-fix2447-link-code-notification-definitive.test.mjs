// fix2447 (HB-1032 addendum 6): a lawful primary_hello
// notification carrying a definitive refusal field on the
// node, the link node, either content array, the ref
// child, or any attrs record was still handled: the
// companion_finish left and the finish budget burned.
// Every layer now answers false before any attempt is
// counted, like the error-only contrast. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')

const resultNode = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: REF }]
		}
	]
})

const notification = () => ({
	tag: 'notification',
	attrs: { type: 'link_code_companion_reg' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'primary_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from(REF) }]
		}
	]
})

const makeHarness = async () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	const sends = []
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => resultNode(),
			sendNode: (node) => {
				sends.push(node)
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
	return { manager, sends }
}

const settle = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const layers = [
	['node', (node, field, value) => Object.assign(node, { [field]: value })],
	['node attrs', (node, field, value) => Object.assign(node.attrs, { [field]: value })],
	['node content array', (node, field, value) => Object.assign(node.content, { [field]: value })],
	['link node', (node, field, value) => Object.assign(node.content[0], { [field]: value })],
	['link attrs', (node, field, value) => Object.assign(node.content[0].attrs, { [field]: value })],
	['link content array', (node, field, value) => Object.assign(node.content[0].content, { [field]: value })],
	['ref child', (node, field, value) => Object.assign(node.content[0].content[0], { [field]: value })],
	['ref attrs', (node, field, value) => Object.assign(node.content[0].content[0].attrs, { [field]: value })]
]

test('fix2447 control: a plain primary_hello is handled and sends the finish', async () => {
	const { manager, sends } = await makeHarness()
	try {
		assert.equal(manager.handleLinkCodeNotification(notification()), true)
		await settle()
		assert.equal(sends.length, 1)
	} finally {
		await manager.dispose()
	}
})

for (const [layer, apply] of layers) {
	test(`fix2447: definitive errors on the ${layer} answers false and burns no budget`, async () => {
		const { manager, sends } = await makeHarness()
		try {
			for (let attempt = 0; attempt < 3; attempt += 1) {
				const candidate = notification()
				apply(candidate, 'errors', [{ message: 'read failed' }])
				assert.equal(manager.handleLinkCodeNotification(candidate), false)
				await settle()
			}

			assert.equal(sends.length, 0)
			// The budget survived: a lawful hello still sends.
			assert.equal(manager.handleLinkCodeNotification(notification()), true)
			await settle()
			assert.equal(sends.length, 1)
		} finally {
			await manager.dispose()
		}
	})
}

test('fix2447: definitive error on the node answers false', async () => {
	const { manager, sends } = await makeHarness()
	try {
		assert.equal(manager.handleLinkCodeNotification(Object.assign(notification(), { error: 'read failed' })), false)
		assert.equal(manager.handleLinkCodeNotification(Object.assign(notification(), { acknowledged: false })), false)
		await settle()
		assert.equal(sends.length, 0)
	} finally {
		await manager.dispose()
	}
})

test('fix2447 contrast: an error-only notification answers false', async () => {
	const { manager, sends } = await makeHarness()
	try {
		assert.equal(manager.handleLinkCodeNotification({ error: 'read failed' }), false)
		await settle()
		assert.equal(sends.length, 0)
	} finally {
		await manager.dispose()
	}
})
