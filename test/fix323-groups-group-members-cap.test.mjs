// fix323-groups-group-members-cap.test.mjs — batch 3.0.23
// group G1 item 68 (HB-970 addendum 2): the send-path
// groupMembers cap sat at 256, below the recorded roster
// ceiling of 1024, so no group above 256 members could be
// sent to at all — and naming a subset would starve the
// members outside it of the sender-key distribution. The
// cap now aligns with the roster ceiling: a 300-member and
// a 1024-member group send, and 1025 members are still
// refused structurally before any frame. Fully offline
// with a stub signal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628999@s.whatsapp.net'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}

const members = (count) => Array.from({ length: count }, (_, i) => `628${100000 + i}@s.whatsapp.net`)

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
		throw new Error('query is not used by these tests')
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

	to(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}
}

class StubSignal {
	constructor() {
		this.keyId = 100
		this.encryptCalls = []
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(peerId, protoBytes) {
		this.encryptCalls.push(peerId)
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
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { signal, port, service }
}

test('HB-970 add. 2: a 300-member group sends and every member receives the distribution', async () => {
	const { port, service } = makeRig()
	try {
		const roster = members(300)
		const sent = await service.send(GROUP, { text: 'grup besar' }, { groupMembers: roster })
		assert.ok(sent.id, 'the send resolved with a message id')
		assert.equal(port.to(GROUP).length, 1, 'one group frame departed')
		const distributed = roster.filter((member) => port.to(member).length === 1)
		assert.equal(distributed.length, 300, 'the sender-key distribution reached all 300 members')
	} finally {
		service.dispose()
	}
})

test('HB-970 add. 2: a group at the 1024 roster ceiling still sends', async () => {
	const { port, service } = makeRig()
	try {
		await service.send(GROUP, { text: 'grup penuh' }, { groupMembers: members(1024) })
		assert.equal(port.to(GROUP).length, 1, 'one group frame departed at the ceiling')
	} finally {
		service.dispose()
	}
})

test('HB-970 add. 2: 1025 members are refused structurally before any frame', async () => {
	const { port, service } = makeRig()
	try {
		await assert.rejects(
			service.send(GROUP, { text: 'grup' }, { groupMembers: members(1025) }),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input',
			'1025 members exceeds the roster ceiling'
		)
		assert.equal(port.messages().length, 0, 'no frame left for the refused list')
		assert.equal(service.deadLetters().length, 0, 'no dead letter for the refused list')
	} finally {
		service.dispose()
	}
})
