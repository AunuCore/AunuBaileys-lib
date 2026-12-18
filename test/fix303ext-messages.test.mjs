// Fix batch 3.0.3 EXTENSION — messages cluster regressions.
//
// Covers: HB-698 add.2 (both acquireLock timers are service-owned
// and never fire after dispose), HB-698 add.3 (group distribution
// stops at dispose — no frame leaves), HB-549 add.3 (group retry
// gate canonicalises LID<->PN like the 1:1 branch), HB-549 add.4
// (group distribution finds a member session under the canonical
// form), HB-660 add.1 messages side (signal/store-failed never
// counts towards escalation), HB-609 add.4 (a redelivered
// parse-failed message never counts as a decrypt failure),
// HB-723 (group receipts expand <participants> per member).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_ID = '628222'
const PN_JID = '628333@s.whatsapp.net'
const PN_ID = '628333'
const LID_JID = '111222333@lid'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = () => sleep(40)

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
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
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}

	messagesTo(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

class StubSignal {
	constructor() {
		this.keyId = 100
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
		this.decryptError = undefined
		this.encryptPeerHook = undefined
		this.encryptPeerIds = []
		this.sessionPeerIds = undefined
		this.resetPeerIds = []
		this.encryptCalls = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa, 0x55]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(peerId, protoBytes) {
		this.encryptCalls += 1
		this.encryptPeerIds.push(peerId)
		if (this.encryptPeerHook !== undefined) {
			this.encryptPeerHook(peerId)
		}

		if (this.sessionPeerIds !== undefined && !this.sessionPeerIds.has(peerId)) {
			throw new SignalError('encrypt-failed', 'failed to encrypt for peer: No session record')
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle(_peerId) {}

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

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async decryptFromGroup(_groupId, _senderId, _body) {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: group decrypt failure')
		}

		return this.plaintext
	}

	async decryptFromPeer(_peerId, _kind, _body) {
		if (this.decryptError !== undefined) {
			throw this.decryptError
		}

		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: decrypt failure')
		}

		return this.plaintext
	}

	async processGroupDistribution(_groupId, _senderId, _distribution) {}
}

const collectEvents = (bus) => {
	const events = {
		upserts: [],
		decryptFailures: [],
		escalations: [],
		lockWatchdog: [],
		receiptUpdates: []
	}
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.lock-watchdog', (e) => events.lockWatchdog.push(e))
	bus.on('message-receipt.update', (e) => events.receiptUpdates.push(e))
	return events
}

const makeStubService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

const incomingTextNode = (from, id, extraAttrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...extraAttrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

// ---- dispose: HB-698 addendum 2 -------------------------------------------------

test('HB-698 add.2: the lock HOLD watchdog timer does not emit after dispose()', async () => {
	const { signal, events, service } = makeStubService({ lockTimeoutMs: 50 })
	// A send whose encryption never settles holds the per-chat lock;
	// its hold watchdog is armed at acquisition (50ms bound).
	let releaseGate
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	signal.encryptForPeer = async (peerId, protoBytes) => {
		signal.encryptPeerIds.push(peerId)
		await gate
		return { kind: 'msg', body: protoBytes }
	}
	const pending = service.send(B_JID, { text: 'menggantung' })
	pending.catch(() => {})
	await waitFor(() => signal.encryptPeerIds.length === 1, 'holder send in flight')
	service.dispose()
	await sleep(200)
	assert.equal(events.lockWatchdog.length, 0, 'no lock-watchdog emit from the hold timer of a disposed service')
	releaseGate()
	await settle()
})

test('HB-698 add.2: the lock WAIT watchdog timer does not emit after dispose()', async () => {
	const { signal, events, service } = makeStubService({ lockTimeoutMs: 50 })
	let releaseGate
	const gate = new Promise((resolve) => {
		releaseGate = resolve
	})
	let first = true
	signal.encryptForPeer = async (peerId, protoBytes) => {
		signal.encryptPeerIds.push(peerId)
		if (first) {
			first = false
			await gate
		}

		return { kind: 'msg', body: protoBytes }
	}
	const holder = service.send(B_JID, { text: 'penahan' })
	holder.catch(() => {})
	await waitFor(() => signal.encryptPeerIds.length === 1, 'holder send in flight')
	// The second send waits on the same chat lock: its wait watchdog
	// is armed. Disposal must silence BOTH queued timers.
	const waiter = service.send(B_JID, { text: 'penunggu' })
	waiter.catch(() => {})
	await sleep(10)
	service.dispose()
	await sleep(200)
	assert.equal(events.lockWatchdog.length, 0, 'no lock-watchdog emit from the wait timer of a disposed service')
	releaseGate()
	await settle()
})

// ---- dispose: HB-698 addendum 3 ---------------------------------------------------

test('HB-698 add.3: a group distribution disposed mid-encryption sends no frame and rejects as disposed', async () => {
	const { signal, port, service } = makeStubService()
	signal.encryptPeerHook = () => {
		service.dispose()
	}
	await assert.rejects(
		service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] }),
		(err) => err instanceof KernelError && err.code === 'messages/disposed',
		'the group send must surface the structured disposed error'
	)
	assert.equal(port.messagesTo(B_JID).length, 0, 'no distribution frame left after dispose')
	assert.equal(port.messagesTo(GROUP).length, 0, 'no group ciphertext frame left after dispose')
	assert.equal(service.deadLetters().length, 0, 'a disposed distribution is not recorded as a dead letter')
})

// ---- group retry gate: HB-549 addendum 3 ---------------------------------------------

test('HB-549 add.3: a group retry receipt from the requester\u2019s LID form is answered for a PN-recorded member', async () => {
	const { port, service } = makeStubService()
	port.identity.link(PN_JID, LID_JID)
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [PN_JID] })
	assert.equal(port.messagesTo(PN_JID).length, 1, 'the seeding send distributed to the PN form')

	port.inject({ tag: 'receipt', attrs: { type: 'retry', to: GROUP, participant: LID_JID, id: 'GR-LID-1' }, content: [] })
	await waitFor(() => port.messagesTo(LID_JID).length === 1, 'distribution re-send to the LID requester')
	service.dispose()
})

test('HB-549 add.3 control: a group retry receipt from an unknown requester is still dropped', async () => {
	const { port, service } = makeStubService()
	port.identity.link(PN_JID, LID_JID)
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [PN_JID] })
	const stranger = '628999@s.whatsapp.net'
	port.inject({ tag: 'receipt', attrs: { type: 'retry', to: GROUP, participant: stranger, id: 'GR-X-1' }, content: [] })
	await settle()
	assert.equal(port.messagesTo(stranger).length, 0, 'no distribution left for a non-member')
	service.dispose()
})

// ---- group distribution session lookup: HB-549 addendum 4 ------------------------------

test('HB-549 add.4: a group send to a LID-only member encrypts under the live PN session', async () => {
	const { signal, port, service } = makeStubService()
	port.identity.link(PN_JID, LID_JID)
	// The only live 1:1 session is under the canonical PN peer id.
	signal.sessionPeerIds = new Set([`${PN_ID}.0`])
	const sent = await service.send(GROUP, { text: 'grup' }, { groupMembers: [LID_JID] })
	assert.equal(sent.chatId, GROUP)
	assert.equal(port.messagesTo(LID_JID).length, 1, 'the distribution stanza left for the LID-named member')
	assert.ok(signal.encryptPeerIds.includes(`${PN_ID}.0`), 'the distribution was encrypted under the canonical peer id')
	assert.ok(!signal.encryptPeerIds.includes('111222333'), 'the raw LID peer id was never used for a session lookup')
	assert.equal(service.deadLetters().length, 0, 'no dead letter for a member whose canonical session is alive')
	service.dispose()
})

// ---- store failure routing: HB-660 addendum 1 (messages side) ----------------------------

test('HB-660 add.1: signal/store-failed never counts towards escalation — the healthy session survives', async () => {
	const { signal, port, events, service } = makeStubService()
	signal.decryptError = new SignalError('store-failed', 'stub: session store write failed after decrypt')
	for (const id of ['SF-1', 'SF-2', 'SF-3']) {
		port.inject(incomingTextNode(B_JID, id))
	}

	await waitFor(() => events.decryptFailures.filter((e) => e.code === 'signal/store-failed').length === 3, 'three store failures surfaced')
	await settle()
	assert.equal(events.escalations.length, 0, 'no escalation from store failures')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session was not reset over a store problem')
	assert.equal(port.receipts().filter((n) => n.attrs?.type === 'retry').length, 0, 'no retry receipt was drawn by a store failure')
	service.dispose()
})

// ---- parse-failure redelivery: HB-609 addendum 4 ------------------------------------------

test('HB-609 add.4: redeliveries of a parse-failed message never count as decrypt failures', async () => {
	const { signal, port, events, service } = makeStubService()
	// Decryption succeeds; the plaintext shape is unknown to this
	// layer, so the first delivery fails PARSING and is never
	// committed (and draws no receipt → the server redelivers).
	signal.plaintext = new Uint8Array([0xba, 0x3e, 0x01, 0x78])
	port.inject(incomingTextNode(B_JID, 'P-1'))
	await waitFor(() => events.decryptFailures.filter((e) => e.code === 'content/unknown-shape').length === 1, 'parse failure surfaced')

	// Each redelivery now fails DECRYPTION (the ratchet key was
	// consumed by the first delivery). Three of them must not
	// escalate or reset the healthy session.
	signal.failDecrypt = true
	for (let i = 0; i < 3; i++) {
		port.inject(incomingTextNode(B_JID, 'P-1'))
	}

	await waitFor(() => events.decryptFailures.filter((e) => e.code === 'signal/decrypt-failed').length === 3, 'three redelivery decrypt failures surfaced')
	await settle()
	assert.equal(events.escalations.length, 0, 'no escalation from redeliveries of a known parse failure')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session was not reset')

	// Control: genuinely undecryptable messages under NEW ids
	// still count, escalate and reset.
	for (const id of ['D-1', 'D-2', 'D-3']) {
		port.inject(incomingTextNode(B_JID, id))
	}

	await waitFor(() => events.escalations.length === 1, 'genuine failures still escalate')
	assert.deepEqual(signal.resetPeerIds, [`${B_ID}.0`], 'the session is recovered after genuine failures (HB-1045: the failing device slot is reset)')
	service.dispose()
})

// ---- group receipt participants: HB-723 ------------------------------------------------------

test('HB-723: a group receipt with a <participants> child emits one receipt per participant', async () => {
	const { port, events, service } = makeStubService()
	port.inject({
		tag: 'receipt',
		attrs: { from: GROUP, id: 'STANZA-1', type: 'read' },
		content: [
			{
				tag: 'participants',
				attrs: {},
				content: [
					{ tag: 'participant', attrs: { key: B_JID, message_id: 'M-1' }, content: [] },
					{ tag: 'participant', attrs: { key: '628444@s.whatsapp.net', message_id: 'M-2' }, content: [] },
					{ tag: 'participant', attrs: { key: '628555@s.whatsapp.net' }, content: [] }
				]
			}
		]
	})
	await settle()
	assert.equal(events.receiptUpdates.length, 1, 'one update event for the stanza')
	const receipts = events.receiptUpdates[0].receipts
	assert.equal(receipts.length, 2, 'one receipt per well-formed participant entry (the malformed entry is dropped)')
	assert.deepEqual(receipts[0], { chatId: GROUP, messageId: 'M-1', participant: B_JID, type: 'read' })
	assert.deepEqual(receipts[1], { chatId: GROUP, messageId: 'M-2', participant: '628444@s.whatsapp.net', type: 'read' })
	service.dispose()
})

test('HB-723 control: a receipt without a <participants> child keeps the single-receipt behaviour', async () => {
	const { port, events, service } = makeStubService()
	port.inject({
		tag: 'receipt',
		attrs: { from: GROUP, id: 'SOLO-1', type: 'read', participant: B_JID },
		content: []
	})
	await settle()
	assert.equal(events.receiptUpdates.length, 1)
	assert.deepEqual(events.receiptUpdates[0].receipts, [{ chatId: GROUP, messageId: 'SOLO-1', type: 'read', participant: B_JID }])
	service.dispose()
})
