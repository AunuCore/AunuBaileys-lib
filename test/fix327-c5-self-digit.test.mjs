// fix327-c5-self-digit.test.mjs — batch 3.0.27 cluster
// C5-recv: HB-684 add.6 (self-recognition compared bare
// peer ids across server classes) and HB-688 add.4 (the
// receive digit binding accepted user "0").

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = () => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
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
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}
			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}
			return results
		}
	}
	const bus = new TypedBus()
	const ev = { upserts: [], decryptFail: [] }
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service }
}

const encNode = (from, id, attrs = {}) => ({
	tag: 'message',
	attrs: { from, id, ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const receipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)

test('HB-684 add.6: an unlinked LID peer sharing our PN digits is a peer, not our echo', async () => {
	const s = makeService()
	try {
		const [settled] = s.port.inject(encNode('628111@lid', 'COLLIDE1'))
		await settled
		await sleep(20)
		assert.equal(s.ev.upserts.length, 1)
		assert.equal(s.ev.upserts[0].fromMe, false, 'the colliding LID peer commits as inbound')
		assert.equal(receipts(s.port).length, 1, 'the peer draws its delivery receipt')
	} finally {
		s.service.dispose()
	}
})

test('HB-684 add.6: sending to the colliding LID peer is not refused as a self-send', async () => {
	const s = makeService()
	try {
		const sent = await s.service.send('628111@lid', { text: 'halo' })
		assert.equal(sent.fromMe, true)
		await assert.rejects(
			s.service.send(SELF, { text: 'halo' }),
			(error) => error?.code === 'messages/self-send-unsupported',
			'control: our own PN address still refuses'
		)
	} finally {
		s.service.dispose()
	}
})

test('HB-688 add.4: a stanza from user "0" takes the unsupported-chat refusal', async () => {
	const s = makeService()
	try {
		const [settled] = s.port.inject(encNode('0@s.whatsapp.net', 'GHOST0'))
		await settled
		await sleep(20)
		assert.equal(s.ev.upserts.length, 0, 'no commit for the nonexistent account')
		assert.equal(receipts(s.port).length, 0, 'no receipt to a dead address')
		// Control: an ordinary peer still commits and receipts.
		const [ok] = s.port.inject(encNode('628222@s.whatsapp.net', 'REAL1'))
		await ok
		await sleep(20)
		assert.equal(s.ev.upserts.length, 1)
		assert.equal(receipts(s.port).length, 1)
	} finally {
		s.service.dispose()
	}
})
