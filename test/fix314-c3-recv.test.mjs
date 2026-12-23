// fix314-c3-recv.test.mjs — 3.0.14 regression tests for the items
// filed after the fix campaign closed (heartbeat run-2553,
// messages-recv focus):
// - HB-698 add. 17: dispose-residue — the async readMessages
//   continuation and the bot-msmsg branches still sent/committed/
//   emitted after dispose.
// - HB-1004 add. 51: MemoryMessageStore.get/getInbound returned
//   the live internal record, and a throwing `then` getter on
//   the receipt port's return escaped raw (swallowing the
//   upsert emit after a landed commit).
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const botKey = new Uint8Array(32).fill(7)

const makeHarness = (options = {}, sendNodeImpl) => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.decrypt-failure', 'messages.meta-ai', 'messages.commit-failed', 'messages.receipt-failed']) {
		bus.on(name, (p) => events.push(`${name}:${p.id ?? p.message?.id ?? ''}`))
	}
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => ({ kind: 'skmsg', body: new Uint8Array([1]) }),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		resetPeer: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => { throw new Error('unused') },
		identityKeyPair: async () => { throw new Error('unused') },
		registrationId: async () => 1
	}
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: sendNodeImpl ?? ((node) => { sent.push(node) }), // fix1983: void ack (push number is a refused primitive ack)
		creds: () => ({ me: { id: ME } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		}
	}
	const svc = new MessagesService(port, bus, options)
	svc.start()
	const inject = (node) => { for (const h of [...(handlers.get(node.tag) ?? [])]) h(node) }
	return { svc, bus, events, sent, inject }
}
const encNode = (id) => ({
	tag: 'message', attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const botChild = (id) => ({
	tag: 'msmsg', attrs: {},
	content: encryptMsmsgBotMessage({ plaintext: buildMessageProto({ text: 'bot hi' }), secret: botKey, iv: new Uint8Array(12).fill(3), messageId: id, targetJid: ME })
})


test('HB-698 add. 17: async readMessages sends nothing after dispose', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((r) => {
			release = r
		})
		const record = { id: 'R1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 }
		const store = { get: () => gate.then(() => record), getInbound: () => gate.then(() => record), upsert: () => {} }
		const h = makeHarness({ store })
		const pending = h.svc.readMessages(PEER, ['R1'])
		await sleep(10)
		if (disposeMid) h.svc.dispose()
		release()
		const total = await pending
		assert.equal(total, disposeMid ? 0 : 1)
		assert.equal(h.sent.filter((n) => n.tag === 'receipt').length, disposeMid ? 0 : 1)
		h.svc.dispose()
	}
})

test('HB-698 add. 17: bot-only msmsg does not commit after dispose', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((r) => {
			release = r
		})
		const upserts = []
		const store = { get: () => undefined, getInbound: () => undefined, upsert: (c, m) => { upserts.push(m.id) } } // fix1980: void ack (push number is a refused primitive ack)
		const h = makeHarness({ store, botMessageSecret: () => gate.then(() => botKey) })
		h.inject({ tag: 'message', attrs: { from: PEER, id: 'BOT2' }, content: [botChild('BOT2')] })
		await sleep(10)
		if (disposeMid) h.svc.dispose()
		release()
		await sleep(30)
		assert.deepEqual(upserts, disposeMid ? [] : ['BOT2'])
		assert.equal(h.events.includes('messages.meta-ai:'), !disposeMid)
		h.svc.dispose()
	}
})

test('HB-698 add. 17: combined enc+msmsg announces nothing after dispose', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((r) => {
			release = r
		})
		const store = { get: () => undefined, getInbound: () => undefined, upsert: () => {} }
		const h = makeHarness({ store, botMessageSecret: () => gate.then(() => botKey) })
		let hookCalls = 0
		h.svc.onContent = () => {
			hookCalls += 1
		}
		h.inject({
			tag: 'message',
			attrs: { from: PEER, id: 'BOT3' },
			content: [botChild('BOT3'), { tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9]) }]
		})
		await sleep(15)
		if (disposeMid) h.svc.dispose()
		release()
		await sleep(30)
		assert.equal(h.events.includes('messages.meta-ai:'), !disposeMid)
		assert.equal(hookCalls, disposeMid ? 0 : 1)
		h.svc.dispose()
	}
})

test('HB-1004 add. 51: MemoryMessageStore copies records out', () => {
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'M1', chatId: PEER, from: ME, fromMe: true, content: { text: 'asli' }, timestamp: 1 })
	const got = store.get(PEER, 'M1')
	got.content.text = 'POISON'
	got.fromMe = false
	const reread = store.get(PEER, 'M1')
	assert.equal(reread.content.text, 'asli')
	assert.equal(reread.fromMe, true)
	assert.notEqual(got, reread)
	store.upsert(PEER, { id: 'M2', chatId: PEER, from: PEER, fromMe: false, content: { text: 'in' }, timestamp: 1 })
	store.getInbound(PEER, 'M2').content.text = 'POISON-IN'
	assert.equal(store.getInbound(PEER, 'M2').content.text, 'in')
})

test('HB-1004 add. 51: throwing then getter on the receipt port return is contained', async () => {
	const evil = {}
	Object.defineProperty(evil, 'then', {
		get() {
			throw new Error('then getter boom')
		}
	})
	const record = { id: 'R5', chatId: PEER, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 }
	const store = { get: () => record, getInbound: () => record, upsert: () => {} }
	const h = makeHarness({ store }, () => evil)
	assert.equal(h.svc.readMessages(PEER, ['R5']), 0)
	assert.deepEqual(h.events, ['messages.receipt-failed:R5'])
	h.svc.dispose()

	const upserts = []
	const store2 = { get: () => undefined, getInbound: () => undefined, upsert: (c, m) => { upserts.push(m.id) } } // fix1980: void ack (push number is a refused primitive ack)
	const h2 = makeHarness({ store: store2 }, () => evil)
	h2.inject(encNode('T5B'))
	await sleep(30)
	assert.deepEqual(upserts, ['T5B'])
	assert.ok(h2.events.includes('messages.upsert:T5B'), 'the upsert emit survives the receipt failure')
	h2.svc.dispose()
})
