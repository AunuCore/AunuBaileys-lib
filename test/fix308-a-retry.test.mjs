// fix308-a-retry.test.mjs — Batch A regression tests for release
// 3.0.8 (receipts):
// - HB-885: only retry receipts serialise on the receipt chain —
//   plain and mediaretry receipts are handled as they arrive, so
//   one slow retry re-send no longer delays every delivery/read/
//   mediaretry update behind it (and the backlog cannot grow
//   without bound behind a stall).
// - HB-696 add. 1: a broadcast (status) read receipt carries the
//   poster as `participant`, exactly like the delivery receipt the
//   same service sends for broadcast — readMessages no longer
//   stamps the participant for groups only.
//
// Harness follows the fix307-a stub style: TypedBus, a stub signal
// engine over a FakePort, deterministic + offline.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const BROADCAST = 'status@broadcast'

const instantSleep = () => Promise.resolve()
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

class StubSignal {
	constructor() {
		this.bundlePeerIds = []
		this.resetPeerIds = []
	}

	resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		// HB-1011: encrypt results are validated as { kind, body };
		// the stub's old { type } shape is malformed now.
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle(peerId) {
		this.bundlePeerIds.push(peerId)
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

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
		// When set, sendNodeTracked waits for this promise before the
		// frame lands — a retry re-send stuck on the wire.
		this.trackedGate = undefined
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
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	async query() {
		throw new Error('query is not used by these tests')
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
		if (this.trackedGate !== undefined) {
			await this.trackedGate
		}

		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

const makeStubService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { receiptUpdates: [], mediaUpdates: [], upserts: [] }
	bus.on('message-receipt.update', (event) => events.receiptUpdates.push(event))
	bus.on('messages.media-update', (event) => events.mediaUpdates.push(event))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, service }
}

// ---- HB-885: non-retry receipts are not chained behind a re-send --------------

test('HB-885: a slow retry re-send does not delay plain or mediaretry receipt updates', async () => {
	const { port, events, service } = makeStubService()
	const sent = await service.send(B_JID, { text: 'lambat' }, { messageId: 'M-SLOW' })
	assert.equal(port.messagesTo(B_JID).length, 1)

	// The re-send of M-SLOW now blocks on the wire.
	let releaseGate
	port.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: sent.id, type: 'retry' } })
	await settle(30)

	// A read receipt and a mediaretry receipt arrive behind it.
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'M-READ', type: 'read' } })
	port.inject({
		tag: 'receipt',
		attrs: { from: B_JID, id: 'M-MEDIA', type: 'mediaretry' },
		content: [{ tag: 'rmr', attrs: {}, content: new Uint8Array([1]) }]
	})
	await settle(200)

	assert.equal(events.receiptUpdates.length, 1, 'the read receipt update was emitted while the re-send was still gated')
	assert.equal(events.receiptUpdates[0].receipts[0].messageId, 'M-READ')
	assert.equal(events.mediaUpdates.length, 1, 'the mediaretry update was emitted while the re-send was still gated')
	assert.equal(events.mediaUpdates[0].updates[0].id, 'M-MEDIA')
	assert.equal(port.messagesTo(B_JID).length, 1, 'the re-send frame itself is still on the wire')

	releaseGate()
	await waitFor(() => port.messagesTo(B_JID).length === 2, 'the gated re-send landed after release')
	service.dispose()
})

test('HB-885: two hundred plain receipts behind a gated retry re-send are all answered immediately', async () => {
	const { port, events, service } = makeStubService()
	const sent = await service.send(B_JID, { text: 'gerbang' }, { messageId: 'M-GATE' })

	let releaseGate
	port.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: sent.id, type: 'retry' } })
	await settle(30)

	for (let i = 0; i < 200; i++) {
		port.inject({ tag: 'receipt', attrs: { from: B_JID, id: `BULK-${i}`, type: 'read' } })
	}

	await settle(250)
	assert.equal(events.receiptUpdates.length, 200, 'no plain receipt waits behind the gated re-send — the backlog does not form')
	assert.equal(port.messagesTo(B_JID).length, 1, 'the re-send is still gated')

	releaseGate()
	await waitFor(() => port.messagesTo(B_JID).length === 2, 'the gated re-send landed after release')
	service.dispose()
})

// ---- HB-696 add. 1: broadcast read receipts carry the participant -------------

test('HB-696 add. 1: a broadcast read receipt carries the poster as participant, like its delivery receipt', async () => {
	const { port, events, service } = makeStubService()
	port.inject({
		tag: 'message',
		attrs: { from: BROADCAST, participant: B_JID, id: 'ST-1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([7, 7, 7]) }]
	})
	await waitFor(() => events.upserts.some((m) => m.id === 'ST-1'), 'the broadcast message committed')

	// Control: the delivery receipt this service sent for the same
	// message already names the poster.
	const delivery = port.receipts().find((n) => n.attrs.id === 'ST-1')
	assert.ok(delivery, 'a delivery receipt left for the broadcast message')
	assert.equal(delivery.attrs.participant, B_JID, 'the delivery receipt names the poster')

	// Batch 3.1.2 amendment (fix1917): an async port ack defers
	// the count into a Promise<number> — only a judged ack
	// counts, so the settled count is awaited.
	assert.equal(await service.readMessages(BROADCAST, ['ST-1']), 1)
	const read = port.receipts().find((n) => n.attrs.type === 'read' && n.attrs.id === 'ST-1')
	assert.ok(read, 'a read receipt left for the broadcast message')
	assert.equal(read.attrs.to, BROADCAST)
	assert.equal(read.attrs.participant, B_JID, 'the read receipt names the poster too')

	// Control: a 1:1 read receipt still carries no participant.
	port.inject({
		tag: 'message',
		attrs: { from: B_JID, id: 'IN-1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([1, 2, 3]) }]
	})
	await waitFor(() => events.upserts.some((m) => m.id === 'IN-1'), 'the 1:1 message committed')
	assert.equal(await service.readMessages(B_JID, ['IN-1']), 1)
	const directRead = port.receipts().find((n) => n.attrs.type === 'read' && n.attrs.id === 'IN-1')
	assert.ok(directRead)
	assert.equal(directRead.attrs.participant, undefined, 'a 1:1 read receipt has no participant')
	service.dispose()
})
