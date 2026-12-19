// fix332-fix1569 — batch 3.0.32 item 1 (HB-1004 addendum 365,
// run-3071): bare Array.isArray / instanceof Uint8Array shape
// probes on the receive child scan threw raw on a revoked
// proxy child/content; the receive queue's catch-all swallowed
// the throw, the stanza acked away permanently, and no
// decrypt-failure, receipt or dead letter ever surfaced. The
// guarded isArrayValue/isBytesValue probes now judge an
// unprobeable child as no child and unprobeable content as no
// bytes, so the stanza reaches its structured verdicts and a
// valid sibling still processes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const NEWS = '120363111@newsletter'
const textBytes = () => buildMessageProto({ text: 'halo masuk' })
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

const makeService = () => {
	const calls = { decrypt: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			calls.decrypt += 1
			return textBytes()
		},
		decryptFromGroup: async () => textBytes(),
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
	for (const name of ['messages.upsert', 'messages.decrypt-failure', 'messages.commit-failed']) {
		bus.on(name, (payload) => {
			const detail = payload?.code ?? ''
			events.push(detail === '' ? name : `${name}:${detail}`)
		})
	}
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, service, events, calls }
}

const encStanza = (id, content) => ({ tag: 'message', attrs: { from: PEER, id, t: '1700000000' }, content })
const validEnc = () => ({ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) })
const settle = async (results) => {
	const values = []
	for (const result of results) values.push(await result)
	return values.some((value) => value === ACK_DECLINED) ? 'ACK_DECLINED' : 'ACK_OK'
}
const upsertsOf = (harness) => harness.events.filter((event) => event === 'messages.upsert').length

test('fix1569: a revoked enc content reaches the structured no-enc verdict, not a silent ack-away', async () => {
	const harness = makeService()
	try {
		const ack = await settle(harness.port.inject(encStanza('F1569-A', [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: revoked() }])))
		assert.equal(ack, 'ACK_OK')
		assert.equal(upsertsOf(harness), 0)
		assert.ok(
			harness.events.some((event) => event.startsWith('messages.decrypt-failure')),
			`the stanza must surface a structured failure, got ${JSON.stringify(harness.events)}`
		)
	} finally {
		harness.service.dispose()
	}
})

test('fix1569: a revoked child ahead of a valid enc does not kill the healthy stanza', async () => {
	const harness = makeService()
	try {
		await settle(harness.port.inject(encStanza('F1569-B', [revoked(), validEnc()])))
		assert.equal(harness.calls.decrypt, 1)
		assert.equal(upsertsOf(harness), 1)
	} finally {
		harness.service.dispose()
	}
})

test('fix1569: a revoked newsletter plaintext ahead of a valid one does not kill the post', async () => {
	const harness = makeService()
	try {
		const node = {
			tag: 'message',
			attrs: { from: NEWS, id: 'F1569-C', t: '1700000000' },
			content: [
				{ tag: 'plaintext', attrs: {}, content: revoked() },
				{ tag: 'plaintext', attrs: {}, content: textBytes() }
			]
		}
		await settle(harness.port.inject(node))
		assert.equal(upsertsOf(harness), 1)
	} finally {
		harness.service.dispose()
	}
})

test('fix1569 control: a healthy enc stanza still decrypts and upserts', async () => {
	const harness = makeService()
	try {
		await settle(harness.port.inject(encStanza('F1569-D', [validEnc()])))
		assert.equal(harness.calls.decrypt, 1)
		assert.equal(upsertsOf(harness), 1)
	} finally {
		harness.service.dispose()
	}
})
