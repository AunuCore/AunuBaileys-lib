// fix1189 (HB-858 addendum 22): a newsletter address with
// a device suffix (`120363999:5@newsletter`) passed the
// send gate — isDigitChatAddress accepted the digit user
// part without checking the device — and framed a message
// to a device-qualified channel address no channel has.
// The newsletter arm now requires device index 0, mirrored
// in relay-extras.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const A_PN = '628222@s.whatsapp.net'
const instantSleep = () => Promise.resolve()
const enc = new TextEncoder()

class StubSignal {
	async encryptForPeer(peerId) {
		return { kind: 'msg', body: enc.encode(`CT:${peerId}`) }
	}

	async decryptFromPeer() {
		throw new SignalError('decrypt-failed', 'unused in send test')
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
		throw new SignalError('decrypt-failed', 'unused in send test')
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

	framesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const makeService = () => {
	const port = new FakePort(new StubSignal(), new IdentityMap())
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep, store: new MemoryMessageStore() })
	service.start()
	return { port, service }
}

test('fix1189: a device-suffixed newsletter address refuses at the send gate', async () => {
	const { port, service } = makeService()
	await assert.rejects(
		() => service.send('120363999:5@newsletter', { text: 'kanal-device' }),
		(error) => error?.code === 'messages/invalid-target'
	)
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 0)
	service.dispose()
})

test('fix1189 control: a plain newsletter address still sends', async () => {
	const { port, service } = makeService()
	await service.send('120363999@newsletter', { text: 'kanal-polos' })
	assert.equal(port.framesTo('120363999@newsletter').length, 1)
	service.dispose()
})

test('fix1189 control: a device-suffixed group address refuses as before', async () => {
	const { service } = makeService()
	await assert.rejects(
		() => service.send('120363999:5@g.us', { text: 'grup-device' }, { groupMembers: [A_PN] }),
		(error) => error?.code === 'messages/invalid-target'
	)
	service.dispose()
})
