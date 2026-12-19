// fix332-fix1571 — batch 3.0.32 item 3 (HB-1004 addendum 367,
// run-3071): validatedStoredRecord's head Array.isArray probe
// sat before its try, so a revoked stored record threw raw
// out of the validator. The retry lookup then reported a
// healthy store as failed (retry-store-failed instead of
// retry-not-found), and the receive committed-check read the
// throw as not-committed, re-decrypting a post-restart
// redelivery and announcing it twice. The guarded head probe
// now answers no-record like every other unreadable settled
// value. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const revoked = () => {
	const revocable = Proxy.revocable({}, {})
	revocable.revoke()
	return revocable.proxy
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (store) => {
	const calls = { decrypt: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			calls.decrypt += 1
			return buildMessageProto({ text: 'halo masuk' })
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) results.push(handler(node))
			return results
		}
	}
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.retry-not-found', 'messages.retry-store-failed']) {
		bus.on(name, (payload) => {
			const detail = payload?.code ?? payload?.reason ?? ''
			events.push(detail === '' ? name : `${name}:${detail}`)
		})
	}
	const service = new MessagesService(port, bus, { sleep: async () => {}, store })
	service.start()
	return { port, service, events, calls }
}

const settle = async (results) => {
	for (const result of results) await result
}
const retryReceipt = (id) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry', t: '1700000000' },
	content: [{ tag: 'registration', attrs: {}, content: new Uint8Array([0x10, 0x92]) }]
})
const encStanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})

test('fix1571: a revoked store record on the retry lookup reads as not-in-store, not store-failed', async () => {
	const store = {
		upsert() {},
		get: () => revoked()
	}
	const harness = makeService(store)
	try {
		await settle(harness.port.inject(retryReceipt('F1571-A')))
		assert.ok(
			harness.events.some((event) => event.startsWith('messages.retry-not-found')),
			`expected retry-not-found, got ${JSON.stringify(harness.events)}`
		)
		assert.ok(!harness.events.some((event) => event.startsWith('messages.retry-store-failed')))
	} finally {
		harness.service.dispose()
	}
})

test('fix1571 control: an absent record takes the same not-in-store verdict', async () => {
	const store = {
		upsert() {},
		get: () => undefined
	}
	const harness = makeService(store)
	try {
		await settle(harness.port.inject(retryReceipt('F1571-B')))
		assert.ok(harness.events.some((event) => event.startsWith('messages.retry-not-found')))
	} finally {
		harness.service.dispose()
	}
})

test('fix1571: a revoked record under the first chat form does not blind the committed-check to the twin form', async () => {
	// Post-restart redelivery: the committed-check walks the
	// chat's address forms (plain, then the hosted twin). The
	// plain form's slot answers a revoked record; the hosted
	// twin holds the genuine committed record. The bare head
	// probe threw on the first form and the check's catch
	// abandoned the whole walk as not-committed, so the
	// redelivery re-decrypted ciphertext whose key material
	// was already consumed. The guarded probe answers
	// no-record for the revoked slot and the walk reaches
	// the twin's evidence.
	const committed = {
		id: 'F1571-C',
		chatId: '628222@hosted',
		from: PEER,
		fromMe: false,
		content: { text: 'halo masuk' },
		timestamp: 1700000000000
	}
	const store = {
		upsert() {},
		get: () => undefined,
		getInbound: (chatId) => (chatId === PEER ? revoked() : chatId === '628222@hosted' ? committed : undefined)
	}
	const harness = makeService(store)
	try {
		await settle(harness.port.inject(encStanza('F1571-C')))
		assert.equal(harness.calls.decrypt, 0, 'the twin form committed evidence must suppress the re-decrypt')
		assert.equal(harness.events.filter((event) => event === 'messages.upsert').length, 0)
	} finally {
		harness.service.dispose()
	}
})

test('fix1571 control: the twin record alone suppresses the re-decrypt the same way', async () => {
	const committed = {
		id: 'F1571-D',
		chatId: '628222@hosted',
		from: PEER,
		fromMe: false,
		content: { text: 'halo masuk' },
		timestamp: 1700000000000
	}
	const store = {
		upsert() {},
		get: () => undefined,
		getInbound: (chatId) => (chatId === '628222@hosted' ? committed : undefined)
	}
	const harness = makeService(store)
	try {
		await settle(harness.port.inject(encStanza('F1571-D')))
		assert.equal(harness.calls.decrypt, 0)
	} finally {
		harness.service.dispose()
	}
})
