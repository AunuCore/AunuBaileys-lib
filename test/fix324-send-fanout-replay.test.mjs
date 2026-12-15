// fix324-send-fanout-replay.test.mjs — batch 3.0.24 SEND
// regressions: HB-1057 addendum 1 (the stored-record snapshot
// dropped peerDevices/ownDevices/statusAudience, so a
// retry-receipt re-send encrypted only the requesting slot),
// HB-1004 addendum 262 (the send result aliased the record
// handed to the store), HB-1057 addendum 2 (a status audience
// naming ourselves dead-lettered as no-session), and HB-809
// addendum 5 (an ownDevices binding deferred by unreadable
// credentials threw after the peer encrypt and dead-lettered).
// Fully offline: stub signal provider + fake port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const PEER_D1 = '628111:1@s.whatsapp.net'
const PEER_D2 = '628111:2@s.whatsapp.net'
const OTHER = '628222@s.whatsapp.net'
const instantSleep = async () => {}
const tick = async (n = 8) => {
	for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
		this.encryptSlots = []
	}
	async encryptForPeer(peerId, protoBytes) {
		this.encryptSlots.push(peerId)
		return { kind: 'msg', body: protoBytes }
	}
	async encryptForGroup(_g, plaintext) {
		return plaintext
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}
	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 43 }
	}
	async processPeerBundle() {}
	async processGroupDistribution() {}
	async decryptFromPeer() {
		return this.plaintext
	}
	async decryptFromGroup() {
		return this.plaintext
	}
	async resetPeer() {}
	async peerSessionInfo() {
		return undefined
	}
	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() {
		return 4242
	}
	async generatePreKeys() {
		return []
	}
	async generateSignedPreKey() {
		return (await this.ownPreKeyBundle()).signedPreKey
	}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.credsReadable = true
	}
	sendNode(node) {
		this.sent.push(node)
		return undefined
	}
	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}
		set.add(handler)
		return () => set.delete(handler)
	}
	state() {
		return 'registered'
	}
	creds() {
		return this.credsReadable ? { me: { id: ME } } : undefined
	}
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	}
	messages() {
		return this.sent.filter((n) => n.tag === 'message')
	}
	async deliver(tag, node) {
		const set = this.handlers.get(tag)
		let out
		for (const h of set ?? []) out = await h(node)
		return out
	}
}

const makeRig = (store = new MemoryMessageStore(), extraOptions = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.fanout-failed', 'messages.dead-letter', 'messages.receipt-failed', 'messages.retry-not-found']) {
		bus.on(name, (e) => events.push({ name, e }))
	}
	const service = new MessagesService(port, bus, { store, sleep: instantSleep, ...extraOptions })
	service.start()
	return { signal, port, bus, service, events, store }
}

const retryReceipt = (from, id) => ({ tag: 'receipt', attrs: { type: 'retry', from, id } })

const frameText = (frame) => {
	const encs = []
	const walk = (nodes) => {
		for (const n of nodes ?? []) {
			if (n.tag === 'enc') encs.push(n)
			if (Array.isArray(n.content)) walk(n.content)
		}
	}
	walk(frame?.content)
	if (encs.length === 0) return 'no-enc'
	try {
		return parseMessageProto(encs[0].content).content?.text ?? 'no-text'
	} catch {
		return 'parse-failed'
	}
}

test('HB-1057 addendum 1: a retry-receipt re-send replays the stored fan-out to every device', async () => {
	const rig = makeRig()
	const { signal, port, service } = rig
	await service.send(PEER, { text: 'fanout' }, { messageId: 'F324-1', peerDevices: [PEER, PEER_D1, PEER_D2] })
	assert.deepEqual([...signal.encryptSlots].sort(), ['628111.0', '628111.1', '628111.2'], 'the original send fans out to three slots')

	signal.encryptSlots = []
	port.sent = []
	await port.deliver('receipt', retryReceipt(PEER_D1, 'F324-1'))
	await tick()
	assert.deepEqual(
		[...signal.encryptSlots].sort(),
		['628111.0', '628111.1', '628111.2'],
		'the re-send encrypts every stored fan-out slot, not only the requesting device'
	)
	assert.equal(port.messages().length, 1, 'exactly one re-send frame leaves')
	service.dispose()
})

test('HB-1057 addendum 1: a stored record with a malformed fan-out list is no record', async () => {
	const tamperingStore = {
		map: new Map(),
		upsert(chatId, message) {
			this.map.set(`${chatId}:${message.id}`, message)
		},
		get(chatId, id) {
			const record = this.map.get(`${chatId}:${id}`)
			if (record === undefined) return undefined
			return { ...record, peerDevices: 'not-a-list' }
		},
		getInbound() {
			return undefined
		}
	}
	const rig = makeRig(tamperingStore)
	const { port, service, events } = rig
	await service.send(PEER, { text: 'fanout' }, { messageId: 'F324-2', peerDevices: [PEER, PEER_D1] })
	port.sent = []
	await port.deliver('receipt', retryReceipt(PEER_D1, 'F324-2'))
	await tick()
	assert.equal(port.messages().length, 0, 'a malformed stored fan-out list answers no re-send')
	assert.ok(
		events.some((entry) => entry.name === 'messages.retry-not-found'),
		'the refusal is observable as retry-not-found'
	)
	service.dispose()
})

test('HB-1004 addendum 262: mutating the send result cannot rewrite the committed record', async () => {
	const naiveStore = {
		map: new Map(),
		upsert(chatId, message) {
			this.map.set(`${chatId}:${message.id}`, message)
		},
		get(chatId, id) {
			return this.map.get(`${chatId}:${id}`)
		},
		getInbound() {
			return undefined
		}
	}
	const rig = makeRig(naiveStore)
	const { port, service } = rig
	const returned = await service.send(PEER, { text: 'original' }, { messageId: 'F324-3' })
	returned.content.text = 'MUTATED'
	port.sent = []
	await port.deliver('receipt', retryReceipt(PEER, 'F324-3'))
	await tick()
	const resend = port.messages().find((n) => n.attrs.id === 'F324-3')
	assert.equal(frameText(resend), 'original', 'the re-send ships the committed text, not the caller mutation')
	service.dispose()

	// Mirror facet: primary and bare-mirror records share no content object.
	const naiveStore2 = {
		map: new Map(),
		upsert(chatId, message) {
			this.map.set(`${chatId}:${message.id}`, message)
		},
		get(chatId, id) {
			return this.map.get(`${chatId}:${id}`)
		},
		getInbound() {
			return undefined
		}
	}
	const rig2 = makeRig(naiveStore2)
	const returned2 = await rig2.service.send(PEER_D1, { text: 'mirror' }, { messageId: 'F324-4' })
	const primary = naiveStore2.get(PEER_D1, 'F324-4')
	const mirror = naiveStore2.get(PEER, 'F324-4')
	assert.ok(primary !== undefined && mirror !== undefined, 'both records committed')
	assert.notEqual(primary.content, mirror.content, 'mirror content is its own copy')
	assert.notEqual(returned2, primary, 'the returned record is not the stored object')
	assert.notEqual(returned2.content, primary.content, 'the returned content is its own copy')
	rig2.service.dispose()
})

test('HB-1057 addendum 2: a status audience naming ourselves is refused as caller input, with no dead letter', async () => {
	const rig = makeRig()
	const { service, events } = rig
	await assert.rejects(
		service.send('status@broadcast', { text: 'status' }, { statusAudience: [ME] }),
		(error) => error.code === 'messages/invalid-input'
	)
	await assert.rejects(
		service.send('status@broadcast', { text: 'status' }, { statusAudience: [PEER, ME] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.equal(service.deadLetters().length, 0, 'no dead letter for a caller input error')
	assert.equal(events.filter((entry) => entry.name === 'messages.fanout-failed').length, 0, 'no fanout-failed noise')
	// Control: a peer audience still posts.
	const posted = await service.send('status@broadcast', { text: 'status' }, { statusAudience: [PEER] })
	assert.ok(posted.id, 'control: a peer audience resolves')
	service.dispose()
})

test('HB-1057 addendum 2: the status branch refuses a self entry when credentials recover mid-send', async () => {
	const flippingStore = {
		inner: new MemoryMessageStore(),
		port: undefined,
		upsert(chatId, message) {
			return this.inner.upsert(chatId, message)
		},
		get(chatId, id) {
			// The duplicate-id guard reads the store inside
			// sendOnce: credentials recover exactly there,
			// after send()'s head check already passed blind.
			if (this.port !== undefined) this.port.credsReadable = true
			return this.inner.get(chatId, id)
		},
		getInbound(chatId, id) {
			return this.inner.getInbound(chatId, id)
		}
	}
	const rig = makeRig(flippingStore)
	flippingStore.port = rig.port
	rig.port.credsReadable = false
	await assert.rejects(
		rig.service.send('status@broadcast', { text: 'status' }, { messageId: 'F324-5', statusAudience: [ME] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.equal(rig.service.deadLetters().length, 0, 'no dead letter for the mid-send refusal')
	assert.deepEqual(rig.signal.encryptSlots, [], 'no encrypt ran for our own slot')
	rig.service.dispose()
})

test('HB-809 addendum 5: an ownDevices binding deferred by unreadable credentials refuses pre-encrypt with no dead letter', async () => {
	const rig = makeRig(new MemoryMessageStore(), {
		deviceRoster: async (jid) => {
			// Credentials recover during the peer roster
			// await — after send()'s head check passed blind,
			// before any encrypt.
			rig.port.credsReadable = true
			return jid === PEER ? [PEER] : []
		}
	})
	rig.port.credsReadable = false
	await assert.rejects(
		rig.service.send(PEER, { text: 'own-devices' }, { ownDevices: [OTHER] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.deepEqual(rig.signal.encryptSlots, [], 'the binding refusal precedes every encrypt')
	assert.equal(rig.service.deadLetters().length, 0, 'no dead letter for a caller input error')
	rig.service.dispose()

	// Control: credentials readable from the head refuse identically.
	const control = makeRig()
	await assert.rejects(
		control.service.send(PEER, { text: 'own-devices' }, { ownDevices: [OTHER] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.deepEqual(control.signal.encryptSlots, [], 'control: no encrypt ran')
	assert.equal(control.service.deadLetters().length, 0, 'control: no dead letter')
	control.service.dispose()
})
