// fix1491 (HB-1038 addendum 17): the bot-pending witness key kept
// the sender's device component, so a payload pended under a LID
// device spelling ('9988776655:5@lid') was invisible to the same
// sender's bare redelivery ('9988776655@lid') once the durable flag
// had been overwritten — the payload was declined as a duplicate
// and lost. The witness key now strips the device component like
// every other sender key in the service.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const B_LID = '9988776655@lid'
const B_LID_DEV = '9988776655:5@lid'
const C = '628333@s.whatsapp.net'
const enc = new TextEncoder()
const settle = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 2000; attempt++) {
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

	async decryptFromPeer() {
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

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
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
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: SELF } }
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

const botKeyBytes = new Uint8Array(32).fill(7)
const wrongKeyBytes = new Uint8Array(32).fill(9)
const msmsgChild = (id) => ({
	tag: 'msmsg',
	attrs: {},
	content: encryptMsmsgBotMessage({
		plaintext: buildOutgoing({ text: 'bot says hi' }).protoBytes,
		secret: botKeyBytes,
		iv: new Uint8Array(12).fill(3),
		messageId: id,
		targetJid: SELF
	})
})
const groupBotNode = (participant, id) => ({
	tag: 'message',
	attrs: { from: GROUP, id, type: 'text', participant },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: enc.encode(id) }, msmsgChild(id)]
})
const groupPlainNode = (participant, id) => ({
	tag: 'message',
	attrs: { from: GROUP, id, type: 'text', participant },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: enc.encode(id) }]
})

const runK1 = async (victimFirst, victimRedelivery) => {
	let mode = 'wrong'
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const events = { upserts: [], metaAi: [] }
	bus.on('messages.upsert', (event) => events.upserts.push(event.message))
	bus.on('messages.meta-ai', (event) => events.metaAi.push(event))
	const service = new MessagesService(port, bus, {
		store: new MemoryMessageStore(),
		sleep: async () => {},
		lockTimeoutMs: 60000,
		botMessageSecret: () => (mode === 'wrong' ? wrongKeyBytes : botKeyBytes)
	})
	service.start()
	port.inject(groupBotNode(victimFirst, 'K1X'))
	await waitFor(() => events.upserts.length === 1, 'victim commit')
	port.inject(groupPlainNode(C, 'K1X'))
	await waitFor(() => events.upserts.length === 2, 'overwriter commit')
	mode = 'right'
	port.inject(groupBotNode(victimRedelivery, 'K1X'))
	await settle()
	const metaAi = events.metaAi.length
	service.dispose()
	return metaAi
}

test('a payload pended under a LID device spelling lands on the bare redelivery', async () => {
	assert.equal(await runK1(B_LID_DEV, B_LID), 1)
})

test('control: the same device spelling redelivery lands too', async () => {
	assert.equal(await runK1(B_LID_DEV, B_LID_DEV), 1)
})
