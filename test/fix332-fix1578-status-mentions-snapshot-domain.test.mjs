// fix332-fix1578 — batch 3.0.32 item 10 (HB-1082 addendum 5,
// run-3072): the stored-record snapshot judged statusMentions with
// the digit-user domain, so a committed status record naming a
// GROUP mention read back as "no record" and the duplicate-id
// guard went blind — a same-id different-content re-send framed a
// second status and overwrote the record. The snapshot now judges
// statusMentions by its own send-gate domain (user-pn/user-lid/
// group). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const C_JID = '628333@s.whatsapp.net'
const GROUP = '120363000001@g.us'

class StubSignal {
	resetPeer() {}
	async encryptForPeer(peerId, plaintext) { return { kind: 'pkmsg', body: plaintext } }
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

const makeService = () => {
	const port = new FakePort(SELF)
	const bus = new TypedBus()
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		groupParticipants: async () => [B_JID, C_JID]
	})
	service.start()
	return { port, store, service }
}

const runCase = async (mentions, messageId) => {
	const { port, store, service } = makeService()
	try {
		await service.send('status@broadcast', { text: 'first content' }, { messageId, statusMentions: mentions })
		const framesAfterFirst = port.messageFrames().length
		const second = await service.send('status@broadcast', { text: 'second content' }, { messageId, statusMentions: mentions }).then(
			() => ({ ok: true }),
			(err) => ({ ok: false, err })
		)
		const framesAfterSecond = port.messageFrames().length
		const storedText = store.get('status@broadcast', messageId)?.content?.text
		return { second, framesAfterFirst, framesAfterSecond, storedText, service, port }
	} catch (err) {
		service.dispose()
		throw err
	}
}

test('fix1578: a group status mention keeps the duplicate-id guard armed', async () => {
	const r = await runCase([GROUP], 'SM-GROUP')
	assert.equal(r.second.ok, false, 'the conflicting re-send is refused')
	assert.ok(r.second.err instanceof KernelError)
	assert.equal(r.second.err.code, 'messages/duplicate-message-id')
	assert.equal(r.framesAfterSecond, r.framesAfterFirst, 'no second frame left')
	assert.equal(r.storedText, 'first content', 'the committed record was not overwritten')
	// The identical re-send (the HB-533 retry shape) stays allowed:
	// the snapshot accepts the group-mention record as a record.
	await r.service.send('status@broadcast', { text: 'first content' }, { messageId: 'SM-GROUP', statusMentions: [GROUP] })
	r.service.dispose()
})

test('fix1578 control: a user status mention keeps the guard armed', async () => {
	const r = await runCase([B_JID], 'SM-USER')
	assert.equal(r.second.ok, false)
	assert.equal(r.second.err.code, 'messages/duplicate-message-id')
	assert.equal(r.framesAfterSecond, r.framesAfterFirst)
	assert.equal(r.storedText, 'first content')
	r.service.dispose()
})
