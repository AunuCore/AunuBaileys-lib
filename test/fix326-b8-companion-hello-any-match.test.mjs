// fix326-b8-companion-hello-any-match.test.mjs — HB-1032
// addendum 3 (batch 3.0.26 item 172): the companion-hello
// handler judged only the FIRST link_code_companion_reg
// node — a non-primary first node (a companion_hello echo)
// masked a valid primary_hello behind it in the same
// notification, companion_finish never left, and pairing
// hung until the ref expired. The handler now takes the
// first node whose stage is primary_hello. Fails when the
// fix is neutralized (toggle-verified).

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

const linkNode = (stage) => ({
	tag: 'link_code_companion_reg',
	attrs: { stage },
	content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
})

const makeManager = () => {
	let current = baseCreds()
	const sent = []
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: (node) => sent.push(node)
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
		saveTimeoutMs: 60
	})
	return { manager, sent }
}

test('HB-1032 add.3: a primary_hello behind a companion_hello echo still finishes', async () => {
	const { manager, sent } = makeManager()
	await manager.requestPairingCode('6281234567890')
	const notification = {
		tag: 'notification',
		attrs: {},
		content: [linkNode('companion_hello'), linkNode('primary_hello')]
	}
	assert.equal(manager.handleLinkCodeNotification(notification), true)
	await sleep(40)
	assert.equal(sent.length, 1)
	await manager.dispose()
})

test('HB-1032 add.3 control: no primary_hello anywhere starts no finish', async () => {
	const { manager, sent } = makeManager()
	await manager.requestPairingCode('6281234567890')
	const notification = {
		tag: 'notification',
		attrs: {},
		content: [linkNode('companion_hello')]
	}
	assert.equal(manager.handleLinkCodeNotification(notification), false)
	await sleep(40)
	assert.equal(sent.length, 0)
	await manager.dispose()
})
