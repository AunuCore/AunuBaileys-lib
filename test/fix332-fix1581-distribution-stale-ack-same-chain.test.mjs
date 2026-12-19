// fix332-fix1581 — batch 3.0.32 item 13 (HB-1043 addendum 53,
// run-3072): distribution ack tracking carried no attempt order,
// so a late error ack for attempt D1 revoked a member whom a
// retry-receipt re-supply D2 (same chain) had already re-served
// and cleanly acked — the member held the chain, yet a
// distribution-failed event lied and the next send re-distributed.
// Tracking now carries a per-(group, member, chain) attempt
// sequence; a superseded attempt's ack only retires its tracking.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const settle = () => new Promise((resolve) => setTimeout(resolve, 120))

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
	inject(node) {
		for (const handler of this.handlers.get(node.tag) ?? []) handler(node)
	}
	state() { return 'registered' }
	creds() { return this.meJid ? { me: { id: this.meJid } } : undefined }
	async query() { throw new Error('query is not used by this test') }
	async sendNode(node) { this.sent.push(node) }
	async sendNodeTracked(node) { this.sent.push(node) }
	framesTo(jid) { return this.sent.filter((node) => node.tag === 'message' && node.attrs && node.attrs.to === jid) }
}

const makeService = () => {
	const port = new FakePort(SELF)
	const bus = new TypedBus()
	const events = { distributionFailed: [] }
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		groupParticipants: async () => [B_JID]
	})
	service.start()
	return { port, events, service }
}

const errorAck = (id) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from: B_JID },
	content: [{ tag: 'error', attrs: { code: '463' }, content: [] }]
})
const cleanAck = (id) => ({ tag: 'ack', attrs: { class: 'message', id, from: B_JID }, content: [] })

test('fix1581 control: a D1 error ack before any re-supply still revokes', async () => {
	const { port, events, service } = makeService()
	await service.send(GROUP, { text: 'g1' }, { messageId: 'G1C', groupMembers: [B_JID] })
	const d1 = port.framesTo(B_JID)[0].attrs.id
	port.inject(errorAck(d1))
	await settle()
	assert.equal(events.distributionFailed.length, 1, 'the current attempt\'s ack surfaces')
	await service.send(GROUP, { text: 'g2' }, { messageId: 'G2C', groupMembers: [B_JID] })
	assert.equal(port.framesTo(B_JID).length, 2, 'the revoked member is re-supplied')
	service.dispose()
})

test('fix1581: a stale D1 error ack after a clean same-chain D2 re-supply revokes nothing', async () => {
	const { port, events, service } = makeService()
	await service.send(GROUP, { text: 'g1' }, { messageId: 'G1B', groupMembers: [B_JID] })
	const d1 = port.framesTo(B_JID)[0].attrs.id
	// B asks again: the group retry receipt re-supplies D2, same chain.
	port.inject({ tag: 'receipt', attrs: { from: B_JID, to: GROUP, id: 'G1B', type: 'retry', participant: B_JID } })
	await settle()
	const distAfterRetry = port.framesTo(B_JID)
	assert.ok(distAfterRetry.length > 1, 'the retry receipt re-supplied the member')
	const d2 = distAfterRetry[distAfterRetry.length - 1].attrs.id
	assert.notEqual(d2, d1)
	port.inject(cleanAck(d2))
	await settle()
	assert.equal(events.distributionFailed.length, 0)
	// The stale D1 error ack arrives late.
	port.inject(errorAck(d1))
	await settle()
	assert.equal(events.distributionFailed.length, 0, 'no failure event for a superseded attempt')
	const distBeforeNext = port.framesTo(B_JID).length
	await service.send(GROUP, { text: 'g2' }, { messageId: 'G2B', groupMembers: [B_JID] })
	assert.equal(port.framesTo(B_JID).length, distBeforeNext, 'the member still holds the chain: no redundant re-supply')
	service.dispose()
})

test('fix1581 control: the latest attempt\'s own error ack still revokes', async () => {
	const { port, events, service } = makeService()
	await service.send(GROUP, { text: 'g1' }, { messageId: 'G1L', groupMembers: [B_JID] })
	// Re-supply D2 via the retry receipt, with no clean ack:
	// D2 is the recorded latest attempt and its error ack is
	// the live verdict.
	port.inject({ tag: 'receipt', attrs: { from: B_JID, to: GROUP, id: 'G1L', type: 'retry', participant: B_JID } })
	await settle()
	const dist = port.framesTo(B_JID)
	assert.ok(dist.length > 1, 'the retry receipt re-supplied the member')
	const d2 = dist[dist.length - 1].attrs.id
	port.inject(errorAck(d2))
	await settle()
	assert.equal(events.distributionFailed.length, 1, 'the latest attempt\'s ack surfaces')
	const distBeforeNext = port.framesTo(B_JID).length
	await service.send(GROUP, { text: 'g2' }, { messageId: 'G2L', groupMembers: [B_JID] })
	assert.equal(port.framesTo(B_JID).length, distBeforeNext + 1, 'the latest attempt\'s ack un-recorded the member')
	service.dispose()
})
