// fix332-fix1579 — batch 3.0.32 item 11 (HB-1082 addendum 6,
// run-3072): the status audience cap of 256 bound each mentioned
// group and the explicit list, but never their aggregate — two
// 200-member groups fanned one status post out to 400 encrypted
// accounts. The deduplicated aggregate is now judged against the
// same cap before any device resolution or encryption. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const GROUP2 = '120363000002@g.us'
const member = (i) => `628${String(100000 + i)}@s.whatsapp.net`

class StubSignal {
	constructor() {
		this.encryptSlots = []
	}
	resetPeer() {}
	async encryptForPeer(peerId, plaintext) {
		this.encryptSlots.push(peerId)
		return { kind: 'pkmsg', body: plaintext }
	}
	async decryptFromPeer() { return buildOutgoing({ text: 'balasan' }).protoBytes }
	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}
	async createGroupSession() { return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 } }
	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) { return plaintext }
	async decryptFromGroup() { return buildOutgoing({ text: 'grup' }).protoBytes }
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() { return 4242 }
}

class FakePort {
	constructor(meJid) {
		this.signal = new StubSignal()
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
	}
	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) { set = new Set(); this.handlers.set(tag, set) }
		set.add(handler)
		return () => set.delete(handler)
	}
	state() { return 'registered' }
	creds() { return this.meJid ? { me: { id: this.meJid } } : undefined }
	async query() { throw new Error('query is not used by this test') }
	async sendNode(node) { this.sent.push(node) }
	async sendNodeTracked(node) { this.sent.push(node) }
	messageFrames() { return this.sent.filter((node) => node.tag === 'message') }
}

const makeService = (participantsOf) => {
	const port = new FakePort(SELF)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		groupParticipants: participantsOf
	})
	service.start()
	return { port, service }
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1579: two 200-member group mentions refuse on the aggregate cap', async () => {
	const rosters = new Map([
		[GROUP, Array.from({ length: 200 }, (_, i) => member(i))],
		[GROUP2, Array.from({ length: 200 }, (_, i) => member(1000 + i))]
	])
	const { port, service } = makeService(async (groupJid) => rosters.get(groupJid) ?? [])
	await assert.rejects(
		service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP, GROUP2] }),
		hasCode('messages/invalid-input'),
		'the 400-account aggregate takes the explicit-audience verdict'
	)
	assert.equal(port.signal.encryptSlots.length, 0, 'nothing was encrypted')
	assert.equal(port.messageFrames().length, 0, 'no frame left')
	service.dispose()
})

test('fix1579: an explicit audience plus a group expansion is capped in aggregate', async () => {
	const roster = Array.from({ length: 200 }, (_, i) => member(1000 + i))
	const { port, service } = makeService(async () => roster)
	const explicit = Array.from({ length: 100 }, (_, i) => member(i))
	await assert.rejects(
		service.send('status@broadcast', { text: 'status' }, { statusAudience: explicit, statusMentions: [GROUP] }),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.signal.encryptSlots.length, 0)
	service.dispose()
})

test('fix1579 control: one 200-member group mention still posts', async () => {
	const roster = Array.from({ length: 200 }, (_, i) => member(i))
	const { port, service } = makeService(async () => roster)
	await service.send('status@broadcast', { text: 'status' }, { statusMentions: [GROUP] })
	const distinct = new Set(port.signal.encryptSlots.map((slot) => slot.split('.')[0])).size
	assert.equal(distinct, 200)
	service.dispose()
})

test('fix1579 control: an explicit audience of 257 still refuses', async () => {
	const { service } = makeService(async () => [])
	const audience = Array.from({ length: 257 }, (_, i) => member(i))
	await assert.rejects(service.send('status@broadcast', { text: 'status' }, { statusAudience: audience }), hasCode('messages/invalid-input'))
	service.dispose()
})
