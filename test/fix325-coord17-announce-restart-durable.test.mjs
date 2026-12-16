// fix325-coord17-announce-restart-durable.test.mjs —
// batch 3.0.25 COORD17 item 425 (HB-698 addendum 47): a
// message whose commit landed but whose announce was cut
// by disposal owed its announce only in memory — after a
// process restart the redelivery found the durable record,
// recognised no owe, and receipted the stanza away without
// ever announcing the stored message. The commit now
// carries a durable announcePending marker the redelivery
// owes the announce from. Fully offline against fake
// ports; the "restart" is a fresh service instance over
// the same store.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 600; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makePort = () => ({
	signal: {
		resetPeer: async () => {},
		peerSessionInfo: async () => undefined,
		encryptForPeer: async (_peer, plaintext) => ({ kind: 'msg', body: plaintext }),
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		processPeerBundle: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12), privateKey: new Uint8Array(32).fill(13) }),
		registrationId: async () => 4242,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 0xaa]), keyId: 1 }),
		processGroupDistribution: async () => {},
		encryptForGroup: async (_group, plaintext) => plaintext,
		decryptFromGroup: async () => buildMessageProto({ text: 'grup' })
	},
	identity: new IdentityMap(),
	sent: [],
	handlers: new Map(),
	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	},
	state: () => 'registered',
	creds: () => ({ me: { id: SELF } }),
	query: async () => {
		throw new Error('unused')
	},
	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	},
	sendNode(node) {
		this.sent.push(node)
	},
	sendNodeTracked(node) {
		this.sent.push(node)
	}
})

const stanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new TextEncoder().encode(id) }]
})

test('item 425: a commit whose announce was cut is announced by the post-restart redelivery', async () => {
	const inner = new MemoryMessageStore()
	let service
	let cut = false
	// The store lands the commit, then disposal lands
	// inside the commit await — the announce is cut
	// before any upsert leaves.
	const store = {
		upsert: async (chatId, message) => {
			inner.upsert(chatId, message)
			if (message.id === 'RESTART1' && !cut) {
				cut = true
				service.dispose()
			}
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const bus1 = new TypedBus()
	const upserts1 = []
	bus1.on('messages.upsert', (event) => upserts1.push(event.message))
	const port1 = makePort()
	service = new MessagesService(port1, bus1, { store, sleep: () => Promise.resolve() })
	service.start()
	port1.inject(stanza('RESTART1'))
	await waitFor(() => cut, 'commit landed and disposal cut the announce')
	await sleep(80)
	assert.equal(upserts1.length, 0, 'the cut announce emitted nothing')
	assert.ok(inner.get(PEER, 'RESTART1'), 'the commit stands in the store')

	// Process restart: a fresh instance over the same
	// store. Its in-memory owe/commit-failure records
	// are empty — only the durable marker can owe the
	// announce.
	const bus2 = new TypedBus()
	const upserts2 = []
	bus2.on('messages.upsert', (event) => upserts2.push(event.message))
	const port2 = makePort()
	const restarted = new MessagesService(port2, bus2, { store, sleep: () => Promise.resolve() })
	try {
		restarted.start()
		port2.inject(stanza('RESTART1'))
		await waitFor(() => upserts2.length === 1, 'post-restart redelivery announces the stored message')
		assert.equal(upserts2[0].id, 'RESTART1')
		assert.equal(upserts2[0].content.text, 'halo')
		assert.ok(
			port2.sent.some((node) => node.tag === 'receipt' && node.attrs.id === 'RESTART1'),
			'the redelivery is receipted after the announce'
		)
		// A second redelivery must not announce twice:
		// the marker cleared with the discharge.
		port2.inject(stanza('RESTART1'))
		await sleep(120)
		assert.equal(upserts2.length, 1, 'no duplicate announce on the next redelivery')
	} finally {
		restarted.dispose()
	}
})

test('item 425 control: a normally announced message is not re-announced after a restart', async () => {
	const store = new MemoryMessageStore()
	const bus1 = new TypedBus()
	const upserts1 = []
	bus1.on('messages.upsert', (event) => upserts1.push(event.message))
	const port1 = makePort()
	const first = new MessagesService(port1, bus1, { store, sleep: () => Promise.resolve() })
	first.start()
	port1.inject(stanza('NORMAL1'))
	await waitFor(() => upserts1.length === 1, 'first announce')
	first.dispose()

	const bus2 = new TypedBus()
	const upserts2 = []
	bus2.on('messages.upsert', (event) => upserts2.push(event.message))
	const port2 = makePort()
	const restarted = new MessagesService(port2, bus2, { store, sleep: () => Promise.resolve() })
	try {
		restarted.start()
		port2.inject(stanza('NORMAL1'))
		await sleep(150)
		assert.equal(upserts2.length, 0, 'the cleared marker owes nothing')
		assert.ok(
			port2.sent.some((node) => node.tag === 'receipt' && node.attrs.id === 'NORMAL1'),
			'the redelivery is still receipted'
		)
	} finally {
		restarted.dispose()
	}
})
