// fix323-send-quoted-sender-target-binding.test.mjs — HB-914
// addendum 9 regression.
//
// assertTargetBoundKeys bound quoted.chat to the send target but
// never bound quoted.sender, which encodes as the context
// participant: a third party who never wrote in the chat rode
// through as the quoted author and the peer received a false
// quote attribution. The sender now binds like a key
// participant: the peer or ourselves in a 1:1, a verified group
// member (or at least a user-address shape) in a group. Fully
// offline with a stub signal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628999@s.whatsapp.net'
const PEER_JID = '628111@s.whatsapp.net'
const MEMBER_JID = '628222@s.whatsapp.net'
const THIRD_JID = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query() {
		throw new KernelError('iq/error', 'no bundle fetch in this rig')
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
		return { me: { id: ME_JID } }
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}
}

class StubSignal {
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([0xaa]), keyId: 7 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async decryptFromGroup() {
		throw new Error('not used')
	}

	async decryptFromPeer() {
		throw new Error('not used')
	}

	async processGroupDistribution() {}

	async resetPeer() {}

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
}

const makeRig = () => {
	const port = new FakePort(new StubSignal())
	const service = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { port, service }
}

const quotedFrom = (chat, sender) => ({ extendedText: { text: 'balasan', quoted: { id: 'Q1', chat, sender, stub: { text: 'asli' } } } })

test('HB-914 addendum 9: a 1:1 quote naming a third-party sender is refused', async () => {
	const { port, service } = makeRig()
	try {
		await assert.rejects(
			service.send(PEER_JID, quotedFrom(PEER_JID, THIRD_JID), { messageId: 'Q-THIRD' }),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input' && err.context?.what === 'quoted.sender',
			'the false attribution is refused structurally'
		)
		assert.equal(port.messages().length, 0, 'no frame left')
		assert.equal(service.deadLetters().length, 0, 'an up-front refusal dead-letters nothing')

		// Controls: the peer as author and ourselves as author pass.
		await service.send(PEER_JID, quotedFrom(PEER_JID, PEER_JID), { messageId: 'Q-PEER' })
		await service.send(PEER_JID, quotedFrom(PEER_JID, ME_JID), { messageId: 'Q-ME' })
		assert.equal(port.messages().length, 2)
	} finally {
		service.dispose()
	}
})

test('HB-914 addendum 9: a group quote binds the sender to the verified members', async () => {
	const { port, service } = makeRig()
	try {
		const members = [PEER_JID, MEMBER_JID]
		await assert.rejects(
			service.send(GROUP, quotedFrom(GROUP, THIRD_JID), { messageId: 'QG-THIRD', groupMembers: members }),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input' && err.context?.what === 'quoted.sender',
			'a non-member author is refused'
		)
		assert.equal(port.messages().length, 0)

		await service.send(GROUP, quotedFrom(GROUP, MEMBER_JID), { messageId: 'QG-MEMBER', groupMembers: members })
		assert.ok(port.messages().some((n) => n.attrs.id === 'QG-MEMBER'), 'a member author passes')
	} finally {
		service.dispose()
	}
})

test('HB-914 addendum 9: a ghost-shaped quoted sender is refused even without a member list', async () => {
	const { port, service } = makeRig()
	try {
		await assert.rejects(
			service.send(GROUP, quotedFrom(GROUP, 'abc@s.whatsapp.net'), { messageId: 'QG-GHOST' }),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input',
			'a sender naming no user address is refused before the group-members refusal'
		)
		assert.equal(port.messages().length, 0)
	} finally {
		service.dispose()
	}
})
