// fix1185 (HB-1038 addendum 12): the bot msmsg failed-open
// budget keyed on the verbatim chat spelling — alternating
// hosted/plain spellings of one bot chat split the budget
// across two keys, so the cap never engaged and the
// permanently-unopenable message retried forever instead
// of dead-lettering. The bot pending key now folds the
// hosted server class, and the durable floor consults the
// hosted twins.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PLAIN = '628222@s.whatsapp.net'
const HOSTED = '628222@hosted'
const instantSleep = () => Promise.resolve()
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

class StubSignal {
	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'halo' }).protoBytes
	}

	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }
	}

	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer() {}
	async peerSessionInfo() {
		return { registrationId: 4242, baseKey: 'base-key' }
	}

	async identityKeyPair() {
		const publicKey = new Uint8Array(33)
		publicKey[0] = 5
		publicKey.fill(12, 1)
		return { publicKey, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal, identity) {
		this.signal = signal
		this.identity = identity
		this.meJid = SELF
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
		return { me: { id: this.meJid } }
	}

	async query() {
		throw new Error('query is not used')
	}

	sendNode(node) {
		this.sent.push(node)
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
}

const makeBotService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, new IdentityMap())
	const bus = new TypedBus()
	const events = { failures: [] }
	bus.on('messages.decrypt-failure', (event) => events.failures.push(event))
	const service = new MessagesService(port, bus, {
		sleep: instantSleep,
		store: new MemoryMessageStore(),
		botMessageSecret: () => new Uint8Array(32).fill(3)
	})
	service.start()
	return { port, events, service }
}

const botNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msmsg' }, content: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) }]
})

test('fix1185: alternating hosted/plain bot redeliveries share one failed-open budget and dead-letter at the cap', async () => {
	const { port, service } = makeBotService()
	for (let index = 0; index < 8; index += 1) {
		port.inject(botNode(index % 2 === 0 ? HOSTED : PLAIN, 'F1185A'))
		await settle()
	}

	assert.equal(service.deadLetters().length, 1)
	service.dispose()
})

test('fix1185 control: same-spelling bot redeliveries dead-letter at the cap', async () => {
	const { port, service } = makeBotService()
	for (let index = 0; index < 7; index += 1) {
		port.inject(botNode(PLAIN, 'F1185C'))
		await settle()
	}

	assert.equal(service.deadLetters().length, 1)
	service.dispose()
})
