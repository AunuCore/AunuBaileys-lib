// fix331-fix1492 — batch 3.0.31 (HB-698 addendum 51,
// run-3056): owe synthesis from the durable
// announcePending marker lived only in the early dedup
// branch — the post-decrypt branch (reached through a
// link learned from the redelivery itself) and the
// channel branch discharged an evicted owe and
// swallowed a committed message unannounced (the owe
// map is single-tier while dedup is two-tier). One
// shared synthesis helper now runs in all three dedup
// branches before discharge. Fully offline: stub
// signal provider + fake port, the run-3056 probe rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const B_LID = '9988776655@lid'
const CHANNEL = '120363000@newsletter'
const enc = new TextEncoder()
const instantSleep = () => Promise.resolve()
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 10000; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 2))
	}

	throw new Error(`timed out waiting for ${label}`)
}
const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

class StubSignal {
	async resetPeer() {}
	async peerSessionInfo() {
		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(_peerId, _kind, _body) {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}
	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup(_groupId, _senderId, _body) {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => { set.delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	async query() {
		throw new Error('query is not used by this test')
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}
}

// Store that disposes the service right after the first
// commit lands (the post-commit dispose window).
class ArmStore extends MemoryMessageStore {
	constructor() {
		super()
		this.service = undefined
		this.armed = false
	}

	upsert(chatId, message) {
		super.upsert(chatId, message)
		if (this.armed) {
			this.armed = false
			this.service.dispose()
		}
	}
}

const makeService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { upserts: [] }
	bus.on('messages.upsert', (event) => events.upserts.push(event.message))
	const store = new ArmStore()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep, lockTimeoutMs: 60000 })
	store.service = service
	service.start()
	return { port, events, service, store }
}

const receipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === undefined)
const peerNode = (from, id, attrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode(id) }]
})
const channelNode = (serverId) => ({
	tag: 'message',
	attrs: { from: CHANNEL, id: `stanza-${serverId}`, server_id: serverId, type: 'text' },
	content: [{ tag: 'plaintext', attrs: {}, content: buildOutgoing({ text: 'post kanal' }).protoBytes }]
})

const evictOwe = (service) => {
	const map = service.announceOwed
	for (let i = 0; i < 10050; i++) {
		map.set(`filler-${i}`, {
			kind: 'signal',
			stage: 'full',
			keys: [`filler-${i}`],
			stored: { id: `f${i}`, chatId: B, from: B, fromMe: false, content: { text: 'x' }, timestamp: 1 },
			sender: B,
			canonicalSender: B,
			groupOrBroadcast: false,
			fromSelf: false,
			botAttempted: false
		})
	}
}

const runChannel = async (evict) => {
	const { port, events, service, store } = makeService()
	store.armed = true
	port.inject(channelNode('K2CH'))
	await waitFor(() => store.getInbound(CHANNEL, 'K2CH') !== undefined, 'channel commit landed')
	await settle(50)
	service.start()
	if (evict) {
		evictOwe(service)
	}

	port.inject(channelNode('K2CH'))
	await waitFor(() => events.upserts.length >= 1, 'channel announce')
	await settle(100)
	service.dispose()
	return events.upserts.length
}

const runSignal = async (evict, redelivery) => {
	const { port, events, service, store } = makeService()
	store.armed = true
	port.inject(peerNode(B, 'K2S'))
	await waitFor(() => store.getInbound(B, 'K2S') !== undefined, 'commit landed')
	await settle(50)
	service.start()
	if (evict) {
		evictOwe(service)
	}

	const receiptsBefore = receipts(port).length
	port.inject(redelivery)
	await waitFor(() => events.upserts.length >= 1, 'signal announce')
	await settle(100)
	service.dispose()
	return { upserts: events.upserts.length, receiptsDelta: receipts(port).length - receiptsBefore }
}

test('fix1492: a channel post whose owe was evicted is synthesized from the marker and announced', async () => {
	assert.equal(await runChannel(true), 1)
})

test('fix1492 control: a channel post whose owe survived discharges as before', async () => {
	assert.equal(await runChannel(false), 1)
})

test('fix1492: a post-decrypt dedup hit synthesizes the evicted owe from the marker', async () => {
	const result = await runSignal(true, peerNode(B_LID, 'K2S', { participant_alt: B }))
	assert.equal(result.upserts, 1)
	assert.equal(result.receiptsDelta, 1)
})

test('fix1492 control: the early dedup branch still synthesizes (addendum 47 shape)', async () => {
	const result = await runSignal(true, peerNode(B, 'K2S'))
	assert.equal(result.upserts, 1)
})

test('fix1492 control: a post-decrypt hit with the owe intact discharges as before', async () => {
	const result = await runSignal(false, peerNode(B_LID, 'K2S', { participant_alt: B }))
	assert.equal(result.upserts, 1)
})
