// fix324-send-target-binding.test.mjs — HB-858 addendum 14
// regression (batch 3.0.24 SEND): target binding diverged
// between the send service, the send queue and the relay
// surfaces — an interop target the service delivers to was
// refused by the queue and the location card, while a
// 40-digit ghost user part the service refuses passed the
// queue gate and burned a per-minute slot. Every gate now
// applies the send path's own binding (segment cap and
// interop form included). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { sendReviewAndPay } from '../dist/esm/services/native-flow.js'
import { KeepInChat, sendLocationButtonCard, validateBroadcastJidList } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const INTEROP = '7-628222@s.whatsapp.net'
const GHOST40 = `${'1'.repeat(40)}@s.whatsapp.net`
const instantSleep = async () => {}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
	}
	async encryptForPeer(_peerId, protoBytes) {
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
		return { me: { id: ME } }
	}
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	}
	messages() {
		return this.sent.filter((n) => n.tag === 'message')
	}
}

const makeService = () => {
	const port = new FakePort(new StubSignal())
	const service = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { port, service }
}

test('HB-858 addendum 14: the service verdict is the reference — interop delivers, ghost40 refuses', async () => {
	const { port, service } = makeService()
	await service.send(INTEROP, { text: 'interop' }, { messageId: 'F324-T0' })
	assert.equal(port.messages()[0]?.attrs.to, INTEROP, 'the interop frame leaves addressed to the interop peer')
	await assert.rejects(
		service.send(GHOST40, { text: 'ghost' }, { messageId: 'F324-T0b' }),
		(error) => error.code === 'messages/invalid-target'
	)
	service.dispose()
})

test('HB-858 addendum 14: the queue gate agrees — interop passes, ghost40 refuses without burning a slot', async () => {
	const { service } = makeService()
	let portCalls = 0
	const queue = new SendQueue(async (chatId, content) => {
		portCalls += 1
		return service.send(chatId, content)
	})
	await queue.send(INTEROP, { text: 'interop' })
	assert.equal(portCalls, 1, 'the interop entry reaches the port')
	await assert.rejects(queue.send(GHOST40, { text: 'ghost' }), (error) => error.code === 'runtime/send-queue-invalid-entry')
	assert.equal(portCalls, 1, 'the ghost entry never reaches the port')
	queue.dispose()

	// The ghost must not burn the per-minute window either.
	let nowMs = 1_000_000
	let sleptTotal = 0
	const paced = new SendQueue(async (chatId, content) => service.send(chatId, content), {
		maxPerMinute: 1,
		now: () => nowMs,
		sleep: async (ms) => {
			sleptTotal += ms
			nowMs += ms
		}
	})
	await assert.rejects(paced.send(GHOST40, { text: 'ghost' }), (error) => error.code === 'runtime/send-queue-invalid-entry')
	await paced.send(PEER, { text: 'legit' })
	assert.equal(sleptTotal, 0, 'the legitimate send behind the ghost waits nothing')
	paced.dispose()
	service.dispose()
})

test('HB-858 addendum 14: relay surfaces agree — location card and keep keys bind like the service', async () => {
	let senderCalls = 0
	const sender = {
		send: async () => {
			senderCalls += 1
			return { id: 'x' }
		}
	}
	await sendLocationButtonCard(sender, INTEROP, { latitude: 1, longitude: 2, name: 'loc' })
	assert.ok(senderCalls > 0, 'the interop location card reaches the sender')
	senderCalls = 0
	await assert.rejects(
		sendLocationButtonCard(sender, GHOST40, { latitude: 1, longitude: 2, name: 'loc' }),
		(error) => error.code === 'service/invalid-request'
	)
	assert.equal(senderCalls, 0, 'the ghost location card never reaches the sender')

	const seen = []
	const keep = new KeepInChat({
		setKept: async (input) => {
			seen.push(input.key)
		}
	})
	await keep.keepMessage({ chat: INTEROP, id: 'K1' })
	assert.equal(seen.length, 1, 'an interop keep key reaches the port')
	await assert.rejects(keep.keepMessage({ chat: GHOST40, id: 'K2' }), (error) => error.code === 'service/keep-in-chat-invalid-key')
	await assert.rejects(
		keep.keepMessage({ chat: PEER, id: 'x'.repeat(5000) }),
		(error) => error.code === 'service/keep-in-chat-invalid-key'
	)
	assert.equal(seen.length, 1, 'ghost and overlong keep keys never reach the port')
})

test('HB-858 addendum 14: the review-and-pay target binding agrees', async () => {
	let senderCalls = 0
	const sender = {
		send: async () => {
			senderCalls += 1
			return { id: 'x' }
		}
	}
	const input = {
		currency: 'IDR',
		referenceId: 'ref-1',
		type: 'physical',
		items: [{ name: 'item', amount: { value: 1000, offset: 100 } }],
		paymentSettings: { identifier: 'pay-1' }
	}
	await sendReviewAndPay(sender, INTEROP, input)
	assert.equal(senderCalls, 1, 'the interop review-and-pay card reaches the sender')
	await assert.rejects(sendReviewAndPay(sender, GHOST40, input), (error) => error.code === 'content/native-flow-invalid-target')
	assert.equal(senderCalls, 1, 'the ghost target never reaches the sender')
})

test('HB-858 addendum 14: the broadcast list binding takes the segment cap', () => {
	assert.throws(
		() => validateBroadcastJidList([`${'1'.repeat(40)}@broadcast`]),
		(error) => error.code === 'service/broadcast-invalid-list'
	)
	// Leading zeros do not count toward the cap: the
	// canonical spelling is what relays.
	assert.deepEqual(validateBroadcastJidList([`${'0'.repeat(20)}123@broadcast`]), ['123@broadcast'])
	assert.deepEqual(validateBroadcastJidList(['123@broadcast', '456@broadcast']), ['123@broadcast', '456@broadcast'])
})
