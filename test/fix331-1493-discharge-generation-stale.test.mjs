// fix331-fix1493 — batch 3.0.31 (HB-698 addendum 52,
// run-3056): dischargeAnnounceOwed was generation-blind
// — its freshness test was the bare disposed latch, so a
// dispose+restart landing mid-discharge (a bot-secret
// resolution, a flag write) left the stale frame
// announcing beside the restarted service's own
// discharge: two upserts, three bot announces, one
// receipt. The discharge now snapshots its generation;
// a stale frame stops whole and re-owes the entry for
// the live generation. Fully offline: the run-3056
// probe rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

const SELF = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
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
const gate = () => {
	let release
	const promise = new Promise((resolve) => {
		release = resolve
	})
	return { promise, release }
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
		return () => { set.delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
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
// commit lands, and can hold the bot-pending flag write
// at a gate (the stale discharge's await window).
class ArmStore extends MemoryMessageStore {
	constructor() {
		super()
		this.service = undefined
		this.armed = false
		this.flagGate = undefined
		this.flagGateEntered = false
	}

	upsert(chatId, message) {
		if (message !== null && typeof message === 'object' && message.botMsmsgPending === true && this.flagGate !== undefined && !this.flagGateEntered) {
			this.flagGateEntered = true
			return this.flagGate.promise.then(() => {
				super.upsert(chatId, message)
			})
		}

		super.upsert(chatId, message)
		if (this.armed) {
			this.armed = false
			this.service.dispose()
		}
	}
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { upserts: [], metaAi: [] }
	bus.on('messages.upsert', (event) => events.upserts.push(event.message))
	bus.on('messages.meta-ai', (event) => events.metaAi.push(event))
	const store = options.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep, lockTimeoutMs: 60000, ...options.serviceOptions })
	if (store instanceof ArmStore) {
		store.service = service
	}

	service.start()
	return { port, events, service, store }
}

const receipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === undefined)
const botKeyBytes = new Uint8Array(32).fill(7)
const msmsgChild = (id) => ({
	tag: 'msmsg',
	attrs: {},
	content: encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: 'bot says hi' }),
		secret: botKeyBytes,
		iv: new Uint8Array(12).fill(3),
		messageId: id,
		targetJid: SELF
	})
})
const peerBotNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode(id) }, msmsgChild(id)]
})

test('fix1493: a dispose+restart mid-discharge announces exactly once', async () => {
	const store = new ArmStore()
	let resolverCalls = 0
	const { port, events, service } = makeService({
		store,
		serviceOptions: {
			botMessageSecret: () => {
				resolverCalls += 1
				if (resolverCalls === 1) {
					return new Promise(() => {})
				}

				return botKeyBytes
			}
		}
	})
	store.armed = true
	port.inject(peerBotNode(B, 'K3A'))
	await waitFor(() => store.getInbound(B, 'K3A') !== undefined, 'commit landed')
	await settle(50)
	service.start()
	store.flagGate = gate()
	port.inject(peerBotNode(B, 'K3A'))
	await waitFor(() => resolverCalls === 1, 'discharge resolver entered')
	service.dispose()
	service.start()
	// With the generation bound, the stale discharge
	// re-owes before the flag write; the gate may never
	// be entered by it. Drive the second discharge
	// either way and release the gate if it was taken.
	await settle(100)
	port.inject(peerBotNode(B, 'K3A'))
	await waitFor(() => events.metaAi.length >= 1, 'second discharge announced')
	await settle(100)
	store.flagGate.release()
	await settle(600)
	assert.equal(events.upserts.length, 1)
	assert.equal(events.metaAi.length, 1)
	assert.equal(receipts(port).length, 1)
	service.dispose()
})

test('fix1493 control: an undisposed discharge announces once', async () => {
	const { port, events, service } = makeService({ serviceOptions: { botMessageSecret: () => botKeyBytes } })
	port.inject(peerBotNode(B, 'K3B'))
	await waitFor(() => events.metaAi.length === 1, 'announced')
	await settle(100)
	assert.equal(events.upserts.length, 1)
	assert.equal(events.metaAi.length, 1)
	assert.equal(receipts(port).length, 1)
	service.dispose()
})
