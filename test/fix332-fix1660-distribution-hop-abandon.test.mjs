// fix332-fix1660-distribution-hop-abandon — HB-885
// addendum 13 (batch 3.0.32 item 92):
// sendDistributionToMember's pre-send checkpoint
// judged disposal and generation but never the
// retry-receipt hop — a distribution encrypt crossing
// the 3-bound hop window (its own bound is 30) framed
// anyway from the abandoned handler, beside the
// redelivery's own frame: two frames and two charges
// per logical receipt, the abandoned charge never
// restored. The checkpoint (and the attempt loop top)
// now refuse an abandoned hop with a pre-send
// verdict, so the handler restores the charge and
// refunds a counted injection.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628999@s.whatsapp.net'
const MEMBER_JID = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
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
	}
	async sendNodeTracked(node) {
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
	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	to(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

class StubSignal {
	constructor() {
		this.encryptCalls = 0
		this.slowNextEncryptMs = 0
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa]), keyId: 100 }
	}
	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}
	async encryptForPeer(peerId, protoBytes) {
		this.encryptCalls += 1
		if (this.slowNextEncryptMs > 0) {
			const delay = this.slowNextEncryptMs
			this.slowNextEncryptMs = 0
			await sleep(delay)
		}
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

const retryReceipt = (id) => ({
	tag: 'receipt',
	attrs: { from: MEMBER_JID, to: GROUP, id, type: 'retry', participant: MEMBER_JID }
})

test('a distribution encrypt crossing the hop window frames nothing; the redelivery answers once', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const failures = []
	bus.on('messages.distribution-failed', (e) => failures.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {}, lockTimeoutMs: 100 })
	service.start()
	try {
		const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [MEMBER_JID] })
		assert.equal(port.to(MEMBER_JID).length, 1, 'setup: the member holds the chain')

		// The distribution encrypt now runs 500ms against a
		// 300ms hop window (3 x lockTimeoutMs): the hop
		// abandons mid-encrypt.
		signal.slowNextEncryptMs = 500
		port.inject(retryReceipt(sent.id))
		await sleep(900)
		assert.equal(port.to(MEMBER_JID).length, 1, 'the abandoned handler framed nothing')
		assert.equal(failures.length, 0, 'the abandoned hop announces no distribution failure')

		// The redelivery answers with exactly one frame —
		// the abandoned charge was restored, not doubled.
		port.inject(retryReceipt(sent.id))
		await waitFor(() => port.to(MEMBER_JID).length === 2, 'the redelivery distribution frame')
		await sleep(150)
		assert.equal(port.to(MEMBER_JID).length, 2, 'one logical receipt, one distribution frame')
	} finally {
		service.dispose()
	}
})

test('control: a distribution encrypt inside the hop window frames normally', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {}, lockTimeoutMs: 100 })
	service.start()
	try {
		const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [MEMBER_JID] })
		port.inject(retryReceipt(sent.id))
		await waitFor(() => port.to(MEMBER_JID).length === 2, 'the distribution re-supply frame')
	} finally {
		service.dispose()
	}
})
