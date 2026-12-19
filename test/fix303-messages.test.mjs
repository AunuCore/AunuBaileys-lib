// Fix batch 3.0.3 — messages cluster regressions.
//
// Receive path: HB-555 add.2 (group retry cap without id), HB-609
// add.2 (parse failure is not a decrypt failure), HB-609 add.3
// (pre-decrypt validation failure is not a decrypt failure), HB-614 add.1
// (retry bundle read on store-miss and in the group branch), HB-684
// (own-device echo), HB-688 (status@broadcast), HB-691 (newsletter),
// HB-694 (store keys namespaced by direction), HB-697 (+ add.1:
// ephemeral parse and relay), HB-700 (inbound commit failure is
// observable, never a decrypt failure).
// Send path: HB-556 add.1 (resolution pinned per send call),
// HB-614 add.2 (retry cap rollback for pre-send failures), HB-616
// add.2 (builder build()/send() byte parity), HB-634 add.1
// (richTagCard secret pinning), HB-658 (+ add.1: messageId
// validation), HB-664 (location card partial failure), HB-676
// (SendQueue clock/wait validation + pump guard), HB-696 (group
// read receipts carry participant + t), HB-698 (+ add.1: timers and
// the retry loop stop at dispose), HB-700 add.1 (commit failure
// after a successful send), HB-703 (retry store lookup failure),
// HB-704 (+ add.1: only genuine no-session SignalErrors map to
// messages/no-session).
// Scan: HB-653 (forwarded context parity), HB-654 (poll __proto__
// option), HB-655 (parse-boundary secret/encKey length).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SessionError, SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import { AIRichBuilder, ButtonBuilder, ButtonV2Builder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto, contentKindOf, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { sendLocationButtonCard } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = () => sleep(40)
const hex = (bytes) => Buffer.from(bytes).toString('hex')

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

	retryReceipts() {
		return this.receipts().filter((node) => node.attrs?.type === 'retry')
	}
}

class TrackedFakePort extends FakePort {
	constructor(signal, meJid) {
		super(signal, meJid)
		this.trackedCalls = []
		this.trackedScript = []
	}

	async sendNodeTracked(node) {
		this.trackedCalls.push(node)
		const step = this.trackedScript.length > 0 ? this.trackedScript.shift() : 'resolve'
		if (step instanceof Error) {
			throw step
		}

		if (typeof step === 'function') {
			await step(node)
		}

		this.sent.push(node)
	}
}

class StubSignal {
	constructor() {
		this.keyId = 100
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
		this.decryptGate = undefined
		this.decryptPeerIds = []
		this.decryptGroupSenderIds = []
		this.distributionSenderIds = []
		this.resetPeerIds = []
		this.bundlePeerIds = []
		this.encryptGate = undefined
		this.encryptError = undefined
		this.encryptScript = []
		this.encryptCalls = 0
		this.activeEncrypts = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa, 0x55]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		this.encryptCalls += 1
		this.activeEncrypts += 1
		try {
			if (this.encryptGate !== undefined) {
				await this.encryptGate
			}

			if (this.encryptScript.length > 0) {
				const next = this.encryptScript.shift()
				if (next instanceof Error) {
					throw next
				}
			}

			if (this.encryptError !== undefined) {
				throw this.encryptError
			}

			return { kind: 'msg', body: protoBytes }
		} finally {
			this.activeEncrypts -= 1
		}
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

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async decryptFromGroup(_groupId, senderId, _body) {
		this.decryptGroupSenderIds.push(senderId)
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: group decrypt failure')
		}

		return this.plaintext
	}

	async decryptFromPeer(peerId, _kind, _body) {
		this.decryptPeerIds.push(peerId)
		if (this.decryptGate !== undefined) {
			await this.decryptGate
		}

		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: decrypt failure')
		}

		return this.plaintext
	}

	async processGroupDistribution(_groupId, senderId, _distribution) {
		this.distributionSenderIds.push(senderId)
	}
}

const collectEvents = (bus) => {
	const events = {
		upserts: [],
		decryptFailures: [],
		escalations: [],
		retryNotFound: [],
		retryUnresolvable: [],
		retryStoreFailed: [],
		receiptFailed: [],
		distributionFailed: [],
		commitFailed: [],
		commitFailedAfterSend: [],
		deadLetter: [],
		lockAbandoned: [],
		lockWatchdog: []
	}
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	bus.on('messages.retry-unresolvable', (e) => events.retryUnresolvable.push(e))
	bus.on('messages.retry-store-failed', (e) => events.retryStoreFailed.push(e))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	bus.on('messages.commit-failed', (e) => events.commitFailed.push(e))
	bus.on('messages.commit-failed-after-send', (e) => events.commitFailedAfterSend.push(e))
	bus.on('messages.dead-letter', (e) => events.deadLetter.push(e))
	bus.on('messages.lock-abandoned', (e) => events.lockAbandoned.push(e))
	bus.on('messages.lock-watchdog', (e) => events.lockWatchdog.push(e))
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

const beBytes = (value, length) => {
	const out = new Uint8Array(length)
	let remaining = value
	for (let i = length - 1; i >= 0; i--) {
		out[i] = remaining & 0xff
		remaining = Math.floor(remaining / 256)
	}

	return out
}

/** A well-formed retry-receipt session bundle (raw 32-byte key forms). */
const retryBundleChildren = () => [
	{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
				]
			},
			{
				tag: 'prekey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
				]
			}
		]
	}
]

const retryReceiptNode = (attrs, withBundle = false) => ({
	tag: 'receipt',
	attrs: { type: 'retry', ...attrs },
	content: withBundle ? retryBundleChildren() : []
})

const incomingTextNode = (from, id, extraAttrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...extraAttrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

// ---- receive: HB-555 addendum 2 ------------------------------------------------

test('HB-555 add.2: group retry receipts WITHOUT an id are capped per (group, requester)', async () => {
	const { port, events, service } = makeStubService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	const seeded = port.messagesTo(B_JID).length
	assert.equal(seeded, 1, 'the seeding group send delivered one distribution')

	for (let i = 0; i < 8; i++) {
		port.inject(retryReceiptNode({ to: GROUP, participant: B_JID }))
	}

	await waitFor(() => events.retryNotFound.filter((e) => e.reason === 'retry-limit').length === 3, 'three retry-limit answers')
	await settle()
	assert.equal(port.messagesTo(B_JID).length - seeded, 5, 'exactly five distribution re-sends left')
	service.dispose()
})

// ---- receive: HB-614 addendum 1 --------------------------------------------------

test('HB-614 add.1: a 1:1 retry bundle is injected even when the id is not in the store', async () => {
	const { signal, port, events, service } = makeStubService()
	port.inject(retryReceiptNode({ from: B_JID, id: 'DIST-9' }, true))
	await waitFor(() => events.retryNotFound.length === 1, 'not-in-store answer')
	assert.equal(events.retryNotFound[0].reason, 'not-in-store')
	// HB-1045: the bundle rebuilds the requesting device's session slot (bare form = device 0).
	assert.deepEqual(signal.bundlePeerIds, [`${B_ID}.0`], 'the bundle was parsed and injected BEFORE the store lookup')
	service.dispose()
})

test('HB-614 add.1: the group retry branch parses and injects a carried bundle', async () => {
	const { signal, port, service } = makeStubService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: 'G-RETRY-1' }, true))
	await waitFor(() => signal.bundlePeerIds.length === 1, 'bundle injected by the group branch')
	assert.deepEqual(signal.bundlePeerIds, [`${B_ID}.0`], 'HB-1045: injected under the requesting device session slot')
	service.dispose()
})

// ---- receive: HB-684 ---------------------------------------------------------------

test('HB-684: an undecryptable own-device echo never strikes, escalates or resets our own session', async () => {
	const { signal, port, events, service } = makeStubService()
	signal.failDecrypt = true
	for (const id of ['E-1', 'E-2', 'E-3']) {
		port.inject(incomingTextNode(A_JID, id, { recipient: B_JID }))
	}

	await settle()
	assert.deepEqual(signal.resetPeerIds, [], 'our own session was not reset')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt was sent to ourselves')
	assert.equal(events.escalations.length, 0)
	assert.equal(events.upserts.length, 0)
	service.dispose()
})

test('HB-684: a decrypted own-device echo commits fromMe in the recipient chat', async () => {
	const { port, events, service } = makeStubService()
	port.inject(incomingTextNode(A_JID, 'ECHO-1', { recipient: B_JID }))
	await waitFor(() => events.upserts.length === 1, 'echo committed')
	const message = events.upserts[0]
	assert.equal(message.chatId, B_JID, 'the echo lands in the chat it was sent to, not in a chat named by our own JID')
	assert.equal(message.fromMe, true)
	assert.equal(message.from, A_JID)
	assert.equal(port.receipts().filter((n) => n.attrs.id === 'ECHO-1').length, 0, 'no delivery receipt for our own message')
	service.dispose()
})

// ---- receive: HB-688 ---------------------------------------------------------------

test('HB-688: status@broadcast decrypts under the poster, never under a ghost "status" peer', async () => {
	const { signal, port, events, service } = makeStubService()
	signal.failDecrypt = true
	const posters = ['628441@s.whatsapp.net', '628442@s.whatsapp.net', '628443@s.whatsapp.net']
	for (const [index, poster] of posters.entries()) {
		port.inject(incomingTextNode('status@broadcast', `ST-${index + 1}`, { participant: poster }))
	}

	await settle()
	// HB-1045: decryption runs under each poster's per-device session slot (bare form = device 0);
	// the .1 names after them are the legacy-slot probes a failed canonical attempt now makes (HB-1027 add. 10).
	assert.deepEqual(signal.decryptPeerIds, ['628441.0', '628442.0', '628443.0', '628441.1', '628442.1', '628443.1'], 'decryption ran under each poster session')
	assert.deepEqual(signal.resetPeerIds, [], 'no ghost peer was reset')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt was addressed to the broadcast')
	assert.equal(events.escalations.length, 0, 'failures from different posters do not accumulate on one counter')
	service.dispose()
})

test('HB-688: a decrypted status commits in the broadcast chat with the poster as sender', async () => {
	const { port, events, service } = makeStubService()
	port.inject(incomingTextNode('status@broadcast', 'ST-OK', { participant: B_JID }))
	await waitFor(() => events.upserts.length === 1, 'status committed')
	assert.equal(events.upserts[0].chatId, 'status@broadcast')
	assert.equal(events.upserts[0].from, B_JID)
	assert.equal(events.upserts[0].fromMe, false)
	service.dispose()
})

// ---- receive: HB-691 ---------------------------------------------------------------

test('HB-691: a newsletter stanza is rejected structurally — no ghost decrypt, no escalation, no receipt to the channel', async () => {
	const { signal, port, events, service } = makeStubService()
	const channel = '120363025123456@newsletter'
	for (const id of ['NL-1', 'NL-2', 'NL-3']) {
		port.inject(incomingTextNode(channel, id))
	}

	await settle()
	assert.deepEqual(signal.decryptPeerIds, [], 'no decryption was attempted under the channel id')
	assert.equal(events.decryptFailures.length, 3)
	assert.ok(events.decryptFailures.every((e) => e.code === 'messages/unsupported-chat'))
	assert.deepEqual(signal.resetPeerIds, [])
	assert.equal(port.sent.length, 0, 'nothing was sent back to the channel')
	assert.equal(events.upserts.length, 0)
	service.dispose()
})

// ---- real-provider rig (HB-609 add.2, HB-694, HB-697 receive, HB-700) -------------

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const makeRealRig = async (serviceOptions = {}) => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	let resets = 0
	const origReset = a.resetPeer.bind(a)
	a.resetPeer = async (...args) => {
		resets += 1
		return origReset(...args)
	}

	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...serviceOptions })
	service.start()
	return { a, b, port, bus, events, service, resets: () => resets }
}

const readFields = (body) => {
	const out = []
	let i = 0
	while (i < body.length) {
		const tag = body[i]
		const field = tag >> 3
		const wire = tag & 7
		i += 1
		if (wire === 0) {
			const start = i
			while (body[i] & 0x80) i += 1
			i += 1
			out.push({ field, wire, start, end: i })
		} else if (wire === 2) {
			let len = 0
			let shift = 0
			while (body[i] & 0x80) {
				len |= (body[i] & 0x7f) << shift
				shift += 7
				i += 1
			}
			len |= (body[i] & 0x7f) << shift
			i += 1
			out.push({ field, wire, start: i, end: i + len })
			i += len
		} else {
			break
		}
	}
	return out
}

const stanzaFromB = async (b, protoBytes, id) => {
	const encrypted = await b.encryptForPeer(A_ID, protoBytes)
	return {
		tag: 'message',
		attrs: { from: B_JID, id, type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
	}
}

/** Two-way handshake so B->A traffic is msg-type afterwards. */
const steadyState = async (rig) => {
	const { b, port, events, service } = rig
	port.inject(await stanzaFromB(b, buildOutgoing({ text: 'halo masuk' }).protoBytes, 'OK-1'))
	await waitFor(() => events.upserts.length === 1, 'handshake first upsert')
	await service.send(B_JID, { text: 'balasan' }, { messageId: 'M0' })
	const stanza = port.messages().find((n) => n.attrs.id === 'M0')
	const enc = stanza.content.find((c) => c.tag === 'enc')
	await b.decryptFromPeer(A_ID, enc.attrs.type, enc.content)
}

test('HB-609 add.2: post-decrypt parse failures never count as decrypt failures — the healthy session survives', async () => {
	const rig = await makeRealRig()
	const { b, port, events, service } = rig
	await steadyState(rig)

	// A proto carrying only field 999: decryption succeeds, the
	// content shape is unknown to this layer.
	const unknownShape = new Uint8Array([0xba, 0x3e, 0x01, 0x78])
	for (const id of ['U-1', 'U-2', 'U-3']) {
		port.inject(await stanzaFromB(b, unknownShape, id))
	}

	await waitFor(() => events.decryptFailures.filter((e) => e.code === 'content/unknown-shape').length === 3, 'three parse failures surfaced')
	await settle()
	assert.equal(events.escalations.length, 0, 'no escalation from content failures')
	assert.equal(rig.resets(), 0, 'the healthy session was not reset')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt was drawn by a parse failure')

	port.inject(await stanzaFromB(b, buildOutgoing({ text: 'masih sehat' }).protoBytes, 'OK-2'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'healthy message still decrypts under the surviving session')
	service.dispose()
})

test('HB-609 add.3: a bogus enc kind never counts as a decrypt failure — the healthy session survives', async () => {
	const rig = await makeRealRig()
	const { b, port, events, service } = rig
	await steadyState(rig)

	// Same valid ciphertext, only the enc type attr is bogus: the
	// engine rejects it as signal/unsupported-kind before touching
	// session state. Pre-fix each strike counted, the third
	// escalated, and the healthy session was reset over it.
	for (const id of ['BOGUS-1', 'BOGUS-2', 'BOGUS-3']) {
		const stanza = await stanzaFromB(b, buildOutgoing({ text: `bogus ${id}` }).protoBytes, id)
		stanza.content[0].attrs.type = 'bogus'
		port.inject(stanza)
	}

	await waitFor(() => events.decryptFailures.filter((e) => e.code === 'signal/unsupported-kind').length === 3, 'three validation failures surfaced')
	await settle()
	assert.equal(events.escalations.length, 0, 'no escalation from kind validation failures')
	assert.equal(rig.resets(), 0, 'the healthy session was not reset')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt was drawn by a kind failure')

	port.inject(await stanzaFromB(b, buildOutgoing({ text: 'masih sehat' }).protoBytes, 'OK-2'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'healthy message still decrypts under the surviving session')
	service.dispose()
})

test('HB-609 add.3: an empty enc body never counts as a decrypt failure — the healthy session survives', async () => {
	const rig = await makeRealRig()
	const { b, port, events, service } = rig
	await steadyState(rig)

	// An empty enc body is no usable enc candidate (HB-609
	// addendum 46 candidate discipline), so the stanza surfaces
	// as messages/no-enc-node before any session state is
	// touched. Pre-fix each strike counted and the third reset
	// the healthy session.
	for (const id of ['EMPTY-1', 'EMPTY-2', 'EMPTY-3']) {
		const stanza = await stanzaFromB(b, buildOutgoing({ text: `empty ${id}` }).protoBytes, id)
		stanza.content[0].content = new Uint8Array(0)
		port.inject(stanza)
	}

	await waitFor(() => events.decryptFailures.filter((e) => e.code === 'messages/no-enc-node').length === 3, 'three validation failures surfaced')
	await settle()
	assert.equal(events.escalations.length, 0, 'no escalation from empty-body failures')
	assert.equal(rig.resets(), 0, 'the healthy session was not reset')
	assert.equal(port.retryReceipts().length, 0, 'no retry receipt was drawn by an empty body')

	port.inject(await stanzaFromB(b, buildOutgoing({ text: 'masih sehat' }).protoBytes, 'OK-2'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'healthy message still decrypts under the surviving session')
	service.dispose()
})

test('HB-609 add.3 control: a genuinely undecryptable message still counts toward escalation', async () => {
	const rig = await makeRealRig()
	const { b, port, events, service } = rig
	await steadyState(rig)

	// Corrupted ciphertext: a real cryptographic failure — it
	// must still count, escalate and recover. This pins the
	// routing selective: only the two validation codes take the
	// non-escalating path. The genuine first message on B's new
	// chain lands first. Batch 3.0.27 (HB-609 add. 111) widened
	// the fresh-chain content verdict to the whole skip window:
	// a garbled ephemeral whose previousCounter still continues
	// the stored chain is provably content-only now. The
	// genuine-strike pattern is therefore an unprovable
	// provenance — a fabricated ephemeral whose
	// previousCounter continues no stored chain.
	port.inject(await stanzaFromB(b, buildOutgoing({ text: 'pembuka rantai' }).protoBytes, 'OK-1'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-1'), 'genuine first message on the new chain commits')
	for (const id of ['BAD-1', 'BAD-2', 'BAD-3']) {
		const stanza = await stanzaFromB(b, buildOutgoing({ text: `bad ${id}` }).protoBytes, id)
		let body = new Uint8Array(stanza.content[0].content)
		// Fabricate the ephemeral (field 1 bytes at offset 3)
		// and rewrite previousCounter (field 3) to continue no
		// stored chain: provenance is unprovable, so the engine
		// MAC failure is a genuine strike.
		const fake = generateX25519KeyPair().publicKey
		body.set(fake.length === 33 ? fake : Uint8Array.from([5, ...fake]), 3)
		const fields = readFields(body.subarray(1))
		const pc = fields.find((field) => field.field === 3)
		body = Uint8Array.from([...body.subarray(0, pc.start + 1), 7, ...body.subarray(pc.end + 1)])
		stanza.content[0].content = body
		port.inject(stanza)
	}

	await waitFor(() => events.decryptFailures.filter((e) => e.code === 'signal/decrypt-failed').length === 3, 'three genuine decrypt failures surfaced')
	await waitFor(() => events.escalations.length === 1, 'genuine failures escalate at the threshold')
	assert.equal(rig.resets(), 1, 'the session is recovered after genuine failures')
	service.dispose()
})

test('HB-697: an ephemeral-wrapped message decrypts, commits and keeps its envelope', async () => {
	const rig = await makeRealRig()
	const { b, port, events, service } = rig
	await steadyState(rig)
	const protoBytes = buildOutgoing({ text: 'pesan rahasia' }, { ephemeral: true }).protoBytes
	port.inject(await stanzaFromB(b, protoBytes, 'EPH-1'))
	await waitFor(() => events.upserts.some((m) => m.id === 'EPH-1'), 'ephemeral message committed')
	const stored = service.messageStore.get(B_JID, 'EPH-1')
	assert.equal(stored.content.text, 'pesan rahasia')
	assert.equal(stored.ephemeral, true)
	assert.equal(events.decryptFailures.length, 0)
	service.dispose()
})

test('HB-694: an inbound message reusing an outbound id does not overwrite the outbound store record', async () => {
	const rig = await makeRealRig()
	const { b, port, events, service } = rig
	await steadyState(rig)
	await service.send(B_JID, { text: 'our-original' }, { messageId: 'OUT-X' })

	port.inject(await stanzaFromB(b, buildOutgoing({ text: 'peer-junk' }).protoBytes, 'OUT-X'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OUT-X' && m.fromMe === false), 'inbound collision message committed')
	const stored = service.messageStore.get(B_JID, 'OUT-X')
	assert.equal(stored.fromMe, true, 'the outbound record survived the collision')
	assert.equal(stored.content.text, 'our-original')

	const resendsBefore = port.messages().filter((n) => n.attrs.id === 'OUT-X').length
	port.inject(retryReceiptNode({ from: B_JID, id: 'OUT-X' }))
	await waitFor(() => port.messages().filter((n) => n.attrs.id === 'OUT-X').length > resendsBefore, 'retry receipt answered with a re-send')
	assert.equal(events.retryNotFound.filter((e) => e.messageId === 'OUT-X').length, 0)
	service.dispose()
})

test('HB-700: a throwing store commit on receive is observable and never chains into a session reset', async () => {
	const throwingStore = {
		upsert() {
			throw new Error('disk full (scripted)')
		},
		get() {
			return undefined
		}
	}
	const rig = await makeRealRig({ store: throwingStore })
	const { b, port, events } = rig
	for (const id of ['C-1', 'C-2', 'C-3']) {
		port.inject(await stanzaFromB(b, buildOutgoing({ text: `pesan ${id}` }).protoBytes, id))
	}

	await waitFor(() => events.commitFailed.length === 3, 'three commit failures surfaced')
	await settle()
	assert.equal(events.upserts.length, 0, 'nothing was announced as committed')
	assert.equal(port.receipts().length, 0, 'no receipt left for an uncommitted message')
	assert.equal(events.escalations.length, 0)
	assert.equal(rig.resets(), 0, 'the healthy session was not reset over a store failure')
	rig.service.dispose()
})

// ---- send: HB-700 addendum 1 --------------------------------------------------------

test('HB-700 add.1: a store commit failure AFTER a successful send resolves with the sent record, no dead letter', async () => {
	const throwingStore = {
		upsert() {
			throw new Error('disk full (scripted)')
		},
		get() {
			return undefined
		}
	}
	const { port, events, service } = makeStubService({ store: throwingStore })
	const sent = await service.send(B_JID, { text: 'sudah terkirim' }, { messageId: 'SENT-1' })
	assert.equal(sent.id, 'SENT-1')
	assert.equal(port.messages().length, 1, 'the frame did leave')
	assert.equal(events.commitFailedAfterSend.length, 1)
	assert.equal(events.commitFailedAfterSend[0].id, 'SENT-1')
	assert.equal(service.deadLetters().length, 0, 'a delivered message is not recorded as a failed dead letter')
	service.dispose()
})

// ---- retry receipts: HB-703 ------------------------------------------------------------

test('HB-703: a throwing store.get on the retry path is reported and never burns the cap', async () => {
	class GetThrowStore {
		constructor() {
			this.inner = new MemoryMessageStore()
			this.throwOnGet = false
		}

		upsert(chatId, message) {
			this.inner.upsert(chatId, message)
		}

		get(chatId, id) {
			// HB-737 addendum 12: the duplicate-id guard now
			// fails closed on a lookup failure, so the store
			// outage starts after the send commits — the
			// retry path is what this test exercises.
			if (this.throwOnGet) {
				throw new Error('db locked (scripted)')
			}

			return this.inner.get(chatId, id)
		}
	}

	const store = new GetThrowStore()
	const { port, events, service } = makeStubService({ store })
	await service.send(B_JID, { text: 'tersimpan' }, { messageId: 'M-703' })
	store.throwOnGet = true
	for (let i = 0; i < 6; i++) {
		port.inject(retryReceiptNode({ from: B_JID, id: 'M-703' }))
	}

	await waitFor(() => events.retryStoreFailed.length === 6, 'six store-failure reports')
	await settle()
	assert.equal(events.retryNotFound.length, 0, 'no misleading retry-limit for a message that is in the store')
	service.dispose()
})

// ---- retry receipts: HB-614 addendum 2 ----------------------------------------------------

test('HB-614 add.2: 1:1 lock-timeout re-sends roll the retry cap back', async () => {
	const { signal, port, events, service } = makeStubService({ lockTimeoutMs: 50 })
	await service.send(B_JID, { text: 'tersimpan' }, { messageId: 'M-CAP' })

	// Hold the per-chat lock with a send whose encryption never settles.
	let releaseGate
	signal.encryptGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const holder = service.send(B_JID, { text: 'penahan' })
	holder.catch(() => {})
	await waitFor(() => signal.activeEncrypts === 1, 'holder send in flight')

	for (let i = 0; i < 6; i++) {
		const before = events.receiptFailed.filter((e) => e.code === 'messages/lock-timeout').length
		port.inject(retryReceiptNode({ from: B_JID, id: 'M-CAP' }))
		await waitFor(() => events.receiptFailed.filter((e) => e.code === 'messages/lock-timeout').length === before + 1, `lock-timeout ${i + 1}`)
	}

	await settle()
	assert.equal(events.retryNotFound.filter((e) => e.reason === 'retry-limit').length, 0, 'the cap was never burned by re-sends that never ran')
	releaseGate()
	await settle()
	service.dispose()
})

test('HB-614 add.2: group distribution failures before any frame leaves roll the group cap back', async () => {
	const { signal, port, events, service } = makeStubService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	// The requester's 1:1 session disappears: every distribution
	// encryption now fails with a genuine no-session error.
	signal.encryptError = new SignalError('encrypt-failed', 'failed to encrypt for peer: No session record')
	for (let i = 0; i < 6; i++) {
		const before = events.distributionFailed.length
		port.inject(retryReceiptNode({ to: GROUP, participant: B_JID, id: `GR-${i}` }))
		await waitFor(() => events.distributionFailed.length === before + 1, `distribution failure ${i + 1}`)
	}

	await settle()
	assert.equal(events.distributionFailed.length, 6)
	assert.ok(events.distributionFailed.every((e) => e.code === 'messages/no-session'))
	assert.equal(events.retryNotFound.filter((e) => e.reason === 'retry-limit').length, 0, 'the group cap was rolled back every time')
	service.dispose()
})

// ---- send: HB-556 addendum 1 -----------------------------------------------------------------

test('HB-556 add.1: a link learned mid-flight does not let a second send to the same peer overtake a hanging one', async () => {
	const signal = new StubSignal()
	const port = new TrackedFakePort(signal, A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const service = new MessagesService(port, bus, { sleep: instantSleep, lockTimeoutMs: 5_000 })
	service.start()
	const LID = '111222333@lid'
	const PN = '628333@s.whatsapp.net'

	// Send A (text to the LID, no rewrite known yet) hangs in its
	// tracked send, holding the LID lock.
	let releaseGate
	port.trackedScript = [
		() =>
			new Promise((resolve) => {
				releaseGate = resolve
			})
	]
	const pendingA = service.send(LID, { text: 'pertama' })
	await waitFor(() => port.trackedCalls.length === 1, 'send A in flight')

	// The LID<->PN link is learned while A hangs (the handleIncoming
	// participant_alt path calls exactly this).
	port.identity.link(PN, LID)

	// Send B is a PN-only kind to the same peer under the same LID
	// spelling: it now resolves to the PN form. It must NOT
	// complete while A is still in flight.
	let bSettled = false
	const pendingB = service
		.send(LID, { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }] } })
		.then((result) => {
			bSettled = true
			return result
		})
	await sleep(80)
	assert.equal(bSettled, false, 'send B waited behind send A instead of taking the other address form\u2019s free lock')
	assert.equal(port.trackedCalls.length, 1, 'no second frame left while A was in flight')

	releaseGate()
	const sentA = await pendingA
	const sentB = await pendingB
	assert.equal(sentA.chatId, LID, 'send A kept the target it locked on')
	assert.equal(sentB.chatId, PN, 'send B went to its resolved PN form, after A')
	assert.equal(port.messages().find((n) => n.attrs.id === sentA.id).attrs.to, LID)
	assert.equal(port.messages().find((n) => n.attrs.id === sentB.id).attrs.to, PN)
	assert.equal(events.lockWatchdog.length, 0)
	service.dispose()
})

// ---- send: HB-658 + addendum 1 ------------------------------------------------------------------

test('HB-658: send() refuses an empty or non-string messageId before any frame leaves', async () => {
	const { port, service } = makeStubService()
	for (const bad of ['', 123, {}]) {
		await assert.rejects(
			service.send(B_JID, { text: 'x' }, { messageId: bad }),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input',
			`messageId ${JSON.stringify(bad)} must be refused`
		)
	}

	assert.equal(port.messages().length, 0, 'no frame left for a refused id')
	const ok = await service.send(B_JID, { text: 'x' }, { messageId: 'ABC123' })
	assert.equal(ok.id, 'ABC123')
	assert.equal(port.messages()[0].attrs.id, 'ABC123')
	service.dispose()
})

// ---- send: HB-704 + addendum 1 ---------------------------------------------------------------------

test('HB-704: a transient SignalError from encryptForPeer is retried as itself, not mapped to no-session', async () => {
	const { signal, service } = makeStubService()
	signal.encryptScript = [new SignalError('lock-timeout', 'stub: signal store stall')]
	const sent = await service.send(B_JID, { text: 'halo' })
	assert.equal(sent.content.text, 'halo')
	assert.equal(signal.encryptCalls, 2, 'the send retried after the transient stall')
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

test('HB-704: a persistent corrupt-session SignalError now fails fast as messages/no-session (HB-636 add. 14)', async () => {
	const { signal, service } = makeStubService()
	signal.encryptError = new SignalError('corrupt-session', 'stub: session record is corrupt')
	// HB-636 add. 14 superseded this test's original pin (the
	// corrupt-session code kept through the whole retry budget):
	// a send-side corrupt-session is deterministic, so the peer
	// is reset once and the send fails fast as the permanent
	// messages/no-session instead of burning the budget on an
	// identical failure.
	await assert.rejects(
		service.send(B_JID, { text: 'halo' }),
		(err) => err instanceof KernelError && err.code === 'messages/no-session',
		'the deterministic failure surfaces as the permanent no-session refusal'
	)
	assert.equal(signal.encryptCalls, 2, 'fail-fast: one canonical attempt plus the legacy .1 slot probe (HB-1027 add. 10), retry budget not burned')
	assert.equal(signal.resetPeerIds.length, 1, 'the corrupt peer was reset exactly once')
	assert.equal(service.deadLetters().length, 1)
	assert.equal(service.deadLetters()[0].errorCode, 'messages/no-session')
	service.dispose()
})

test('HB-704: a genuine no-session SignalError still maps to messages/no-session, permanently', async () => {
	const { signal, service } = makeStubService()
	signal.encryptError = new SignalError('encrypt-failed', 'failed to encrypt for peer: No session record')
	await assert.rejects(
		service.send(B_JID, { text: 'halo' }),
		(err) => err instanceof KernelError && err.code === 'messages/no-session'
	)
	// HB-1045: one send attempt probes the canonical per-device slot and the legacy bare-name slot;
	// the permanent verdict still lands without burning the retry budget.
	assert.equal(signal.encryptCalls, 2, 'a permanent failure is not retried')
	service.dispose()
})

test('HB-704 add.1: a transient SignalError during group distribution is retried by the distribution budget', async () => {
	const { signal, port, service } = makeStubService()
	signal.encryptScript = [new SignalError('lock-timeout', 'stub: signal store stall')]
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	assert.equal(signal.encryptCalls, 2, 'the distribution retried after the transient stall')
	assert.equal(port.messagesTo(B_JID).length, 1, 'the distribution stanza left')
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

// ---- send: HB-634 addendum 1 ---------------------------------------------------------------------

test('HB-634 add.1: a richTagCard retry stamps the SAME messageSecret on every attempt', async () => {
	const signal = new StubSignal()
	const port = new TrackedFakePort(signal, A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	port.trackedScript = [new TransportError('send-failed', 'scripted transient failure'), 'resolve']
	const sent = await service.send(B_JID, { richTagCard: { text: 'Halo' } })
	assert.equal(port.trackedCalls.length, 2, 'one failed attempt and one successful retry')
	const secrets = port.trackedCalls.map((stanza) => {
		const enc = stanza.content.find((c) => c.tag === 'enc')
		return hex(parseMessageProto(enc.content).messageSecret)
	})
	assert.equal(secrets[0], secrets[1], 'both attempts carried the pinned secret')
	assert.equal(hex(sent.messageSecret), secrets[1], 'the committed record names the secret the peer received')
	assert.equal(events.deadLetter.length, 0)
	service.dispose()
})

// ---- send: HB-664 -----------------------------------------------------------------------------------

test('HB-664: a location card whose second send fails reports the partial delivery', async () => {
	const calls = []
	const sender = {
		send: async (_jid, content) => {
			calls.push(contentKindOf(content))
			if (calls.length === 2) {
				throw new KernelError('transport/send-failed', 'scripted card send failure')
			}

			return { id: 'LOC-1' }
		}
	}
	await assert.rejects(
		sendLocationButtonCard(sender, B_JID, { latitude: -7.1, longitude: 112.7, name: 'Rumah' }),
		(err) =>
			err instanceof KernelError &&
			err.code === 'content/location-card-partial' &&
			err.context?.locationSent === true &&
			err.context?.locationMessageId === 'LOC-1' &&
			err.context?.cause === 'transport/send-failed',
		'the error must carry the partial state so the caller can retry only the card'
	)
	assert.deepEqual(calls, ['location', 'interactive'], 'the location left first, then the card failed')

	const okCalls = []
	const okSender = {
		send: async (_jid, content) => {
			okCalls.push(contentKindOf(content))
			return { id: `ID-${okCalls.length}` }
		}
	}
	const built = await sendLocationButtonCard(okSender, B_JID, { latitude: -7.1, longitude: 112.7, name: 'Rumah' })
	assert.equal(okCalls.length, 2)
	assert.ok(built.cardBytes.length > 0)
})

// ---- send queue: HB-676 --------------------------------------------------------------------------------

test('HB-676: SendQueue validates the injected clock and wait in its constructor', () => {
	const port = async () => {}
	assert.throws(
		() => new SendQueue(port, { now: 'not-a-function' }),
		(err) => err instanceof KernelError && err.code === 'runtime/send-queue-invalid-options'
	)
	assert.throws(
		() => new SendQueue(port, { sleep: 42 }),
		(err) => err instanceof KernelError && err.code === 'runtime/send-queue-invalid-options'
	)
})

test('HB-676: a throwing injected clock is isolated, never hangs or drops the entry', async () => {
	let broken = true
	const now = () => {
		if (broken) {
			throw new Error('host clock boom')
		}

		return Date.now()
	}
	const queue = new SendQueue(async () => 'ok', { now, sleep: async () => {} })
	// HB-1004 addendum 109: the clock read is guarded — a
	// throwing host clock degrades to the wall clock, so
	// entries send instead of rejecting or hanging.
	assert.equal(await queue.send(B_JID, { text: 'satu' }), 'ok')
	assert.equal(await queue.send(B_JID, { text: 'dua' }), 'ok', 'the second entry sends on the fallback clock')
	broken = false
	assert.equal(await queue.send(B_JID, { text: 'tiga' }), 'ok', 'the queue keeps draining')
	await queue.idle()
	queue.dispose()
})

test('HB-676: a throwing injected sleep rejects the waiting entry instead of orphaning the pump', async () => {
	const queue = new SendQueue(async () => 'ok', {
		minDelayMs: 1000,
		now: () => 0,
		sleep: async () => {
			throw new Error('host sleep boom')
		}
	})
	assert.equal(await queue.send(B_JID, { text: 'satu' }), 'ok')
	await assert.rejects(
		queue.send(B_JID, { text: 'dua' }),
		(err) => err instanceof KernelError && err.code === 'runtime/send-queue-wait-failed'
	)
	await queue.idle()
	queue.dispose()
})

// ---- read receipts: HB-696 --------------------------------------------------------------------------------

test('HB-696: group read receipts carry the author as participant and a t; 1:1 receipts carry no participant', async () => {
	const { port, events, service } = makeStubService()
	port.inject({
		tag: 'message',
		attrs: { from: GROUP, participant: B_JID, id: 'G-1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9]) }]
	})
	await waitFor(() => events.upserts.some((m) => m.id === 'G-1'), 'group message committed')
	assert.equal(service.readMessages(GROUP, ['G-1']), 1)
	const groupRead = port.receipts().find((n) => n.attrs.type === 'read' && n.attrs.id === 'G-1')
	assert.ok(groupRead, 'a read receipt left for the group message')
	assert.equal(groupRead.attrs.participant, B_JID, 'the receipt names the message author')
	assert.match(groupRead.attrs.t ?? '', /^\d+$/, 'the receipt carries unix-second t')

	port.inject(incomingTextNode(B_JID, 'IN-1'))
	await waitFor(() => events.upserts.some((m) => m.id === 'IN-1'), '1:1 message committed')
	assert.equal(service.readMessages(B_JID, ['IN-1']), 1)
	const directRead = port.receipts().find((n) => n.attrs.type === 'read' && n.attrs.id === 'IN-1')
	assert.ok(directRead)
	assert.equal(directRead.attrs.participant, undefined, 'a 1:1 read receipt has no participant')
	service.dispose()
})

// ---- dispose: HB-698 + addendum 1 ----------------------------------------------------------------------------

test('HB-698: the lock abandon timer does not emit after dispose()', async () => {
	const { signal, events, service } = makeStubService({ lockTimeoutMs: 50 })
	signal.encryptGate = new Promise(() => {})
	const pending = service.send(B_JID, { text: 'menggantung' })
	await assert.rejects(pending, (err) => err instanceof KernelError && err.code === 'messages/lock-timeout')
	service.dispose()
	await sleep(700)
	assert.equal(events.lockAbandoned.length, 0, 'no lock-abandoned emit from a disposed service (abandon bound was 500ms)')
})

test('HB-698: the receive watchdog does not emit after dispose()', async () => {
	const { signal, port, events, service } = makeStubService({ lockTimeoutMs: 50 })
	signal.decryptGate = new Promise(() => {})
	port.inject(incomingTextNode(B_JID, 'W-1'))
	port.inject(incomingTextNode(B_JID, 'W-2'))
	await sleep(10)
	service.dispose()
	await sleep(150)
	assert.equal(events.lockWatchdog.length, 0, 'no lock-watchdog emit from a disposed service')
})

test('HB-698 add.1: a send disposed during retry backoff stops — no further attempts, no dead-letter emit', async () => {
	const signal = new StubSignal()
	const port = new TrackedFakePort(signal, A_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	let releaseSleep
	let sleepCalls = 0
	const gatedSleep = () => {
		sleepCalls += 1
		if (sleepCalls === 1) {
			return new Promise((resolve) => {
				releaseSleep = resolve
			})
		}

		return Promise.resolve()
	}
	const service = new MessagesService(port, bus, { sleep: gatedSleep })
	service.start()
	port.trackedScript = [
		() => {
			throw new SessionError('not-open', 'scripted closed session')
		}
	]
	port.sendNodeTracked = async (node) => {
		port.trackedCalls.push(node)
		throw new SessionError('not-open', 'scripted closed session')
	}
	const pending = service.send(B_JID, { text: 'halo' })
	const rejection = assert.rejects(pending, (err) => err instanceof KernelError)
	await waitFor(() => sleepCalls === 1, 'first backoff reached')
	service.dispose()
	releaseSleep()
	await rejection
	await settle()
	assert.equal(port.trackedCalls.length, 1, 'no further attempt ran after dispose')
	assert.equal(events.deadLetter.length, 0, 'no dead-letter was emitted after dispose')
})

// ---- proto: HB-697 --------------------------------------------------------------------------------------------

test('HB-697: parse unwraps the ephemeral wrapper (text, view-once image) and relay preserves it', () => {
	const textBytes = buildMessageProto({ text: 'halo' }, { ephemeral: true })
	const parsedText = parseMessageProto(textBytes)
	assert.deepEqual(parsedText.content, { text: 'halo' })
	assert.equal(parsedText.ephemeral, true)

	// The hand-encoded wire form (field 40 wrapping field 1),
	// independent of the build option.
	const inner = buildMessageProto({ text: 'halo' })
	const innerWrap = new Uint8Array([0x0a, inner.length, ...inner])
	const wire = new Uint8Array([0xc2, 0x02, innerWrap.length, ...innerWrap])
	const parsedWire = parseMessageProto(wire)
	assert.deepEqual(parsedWire.content, { text: 'halo' })
	assert.equal(parsedWire.ephemeral, true)

	const media = {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/jpeg',
		fileSha256: new Uint8Array(32).fill(0x11),
		fileEncSha256: new Uint8Array(32).fill(0x22),
		mediaKey: new Uint8Array(32).fill(0x33),
		fileLength: 1234,
		directPath: '/m/abc',
		mediaKeyTimestamp: 1700000000
	}
	const voBytes = buildMessageProto({ image: { ...media, viewOnce: true } }, { ephemeral: true, viewOnce: 'v2' })
	const parsedVo = parseMessageProto(voBytes)
	assert.equal(contentKindOf(parsedVo.content), 'image')
	assert.equal(parsedVo.ephemeral, true)
	assert.equal(parsedVo.viewOnce, 'v2')

	// Relay (HB-697 addendum 1): the ephemeral proto parses and the
	// rebuilt bytes keep the wrapper and the content.
	const relayed = relayOutgoing(textBytes)
	const parsedRelay = parseMessageProto(relayed.protoBytes)
	assert.deepEqual(parsedRelay.content, { text: 'halo' })
	assert.equal(parsedRelay.ephemeral, true)
})

// ---- proto: HB-653 -----------------------------------------------------------------------------------------------

test('HB-653: forwarded context parity — parse recovers it for every shape, relay re-stamps it', () => {
	const media = {
		url: 'https://mmg.whatsapp.net/m/abc',
		mimetype: 'image/jpeg',
		fileSha256: new Uint8Array(32).fill(0x11),
		fileEncSha256: new Uint8Array(32).fill(0x22),
		mediaKey: new Uint8Array(32).fill(0x33),
		fileLength: 1234,
		directPath: '/m/abc',
		mediaKeyTimestamp: 1700000000
	}
	// Generate side: the forward wrapper is the one path that
	// stamps the context.
	const forwardedImage = buildMessageProto({ forward: { content: { image: { ...media } }, score: 3 } })

	// Parse side: the context is recovered on the ParsedMessage for
	// a media shape too (before, only extended text surfaced it),
	// and the content value itself stays clean.
	const parsed = parseMessageProto(forwardedImage)
	assert.equal(parsed.forwarded, true)
	assert.equal(parsed.forwardingScore, 3)
	assert.equal(parsed.content.image.isForwarded, undefined)
	assert.deepEqual(
		{ url: parsed.content.image.url, fileLength: parsed.content.image.fileLength },
		{ url: media.url, fileLength: media.fileLength }
	)

	// Relay side: the rebuilt bytes carry the same context.
	const parsedRelay = parseMessageProto(relayOutgoing(forwardedImage).protoBytes)
	assert.equal(parsedRelay.forwarded, true, 'relay keeps the forwarded flag')
	assert.equal(parsedRelay.forwardingScore, 3, 'relay keeps the forwarding score')
	assert.equal(parsedRelay.content.image.url, media.url)

	const textForward = buildMessageProto({ forward: { content: { text: 'diteruskan' }, score: 1 } })
	const parsedText = parseMessageProto(textForward)
	assert.equal(parsedText.forwarded, true)
	assert.deepEqual(parsedText.content, { extendedText: { text: 'diteruskan' } }, 'the parsed content stays clean')
	const parsedTextRelay = parseMessageProto(relayOutgoing(textForward).protoBytes)
	assert.equal(parsedTextRelay.forwarded, true)
	assert.equal(parsedTextRelay.forwardingScore, 1)
})

// ---- poll: HB-654 ---------------------------------------------------------------------------------------------------

test('HB-654: a poll option named __proto__ is counted like any other option', () => {
	const { service } = makeStubService()
	const polls = new PollManager(service)
	polls.registerPoll({ id: 'POLL-1', chatId: B_JID, name: 'Pilih', options: ['__proto__', 'biasa'] })
	polls.ingestDecodedVote({ pollId: 'POLL-1', voter: B_JID, selectedHashes: [sha256HexOf('__proto__')] })
	const results = polls.getResults('POLL-1')
	assert.ok(Object.prototype.hasOwnProperty.call(results.counts, '__proto__'), 'the __proto__ option exists as an own count')
	assert.equal(results.counts['__proto__'], 1)
	assert.equal(results.counts['biasa'], 0)
	assert.equal(results.totalVoters, 1)
	assert.equal({}.polluted, undefined, 'no prototype pollution')
	service.dispose()
})

// ---- proto: HB-655 -----------------------------------------------------------------------------------------------------

test('HB-655: parse refuses a messageSecret or poll encKey that is not exactly 32 bytes', () => {
	const badContext = new ProtoWriter().bytesField(3, new Uint8Array(16).fill(1)).finish()
	const badSecretProto = new Uint8Array([
		...buildMessageProto({ text: 'halo' }),
		...new ProtoWriter().bytesField(35, badContext).finish()
	])
	assert.throws(
		() => parseMessageProto(badSecretProto),
		(err) => err instanceof KernelError && err.code === 'content/invalid-message-secret'
	)

	const goodContext = new ProtoWriter().bytesField(3, new Uint8Array(32).fill(1)).finish()
	const goodSecretProto = new Uint8Array([
		...buildMessageProto({ text: 'halo' }),
		...new ProtoWriter().bytesField(35, goodContext).finish()
	])
	assert.equal(parseMessageProto(goodSecretProto).messageSecret.length, 32)

	const optionMsg = new ProtoWriter().stringField(1, 'a').finish()
	const badPollInner = new ProtoWriter().bytesField(1, new Uint8Array(16).fill(2)).stringField(2, 'P').bytesField(3, optionMsg).finish()
	const badPollProto = new ProtoWriter().bytesField(64, badPollInner).finish()
	assert.throws(
		() => parseMessageProto(badPollProto),
		(err) => err instanceof KernelError && err.code === 'content/invalid-poll-enc-key'
	)

	const goodPoll = buildMessageProto({ pollCreation: { name: 'P', options: ['a'], encKey: new Uint8Array(32).fill(3) } })
	assert.equal(parseMessageProto(goodPoll).content.pollCreation.encKey.length, 32)
})

// ---- builders: HB-616 addendum 2 ------------------------------------------------------------------------------------------

const makeRecordingSender = () => {
	const sent = []
	return {
		sent,
		send: async (_jid, content, options) => {
			sent.push(buildOutgoing(content, options))
			return { ok: true }
		}
	}
}

test('HB-616 add.2: builder build() bytes are the bytes send() delivers (Button, ButtonV2, Carousel)', async () => {
	const buttonSender = makeRecordingSender()
	const button = new ButtonBuilder(buttonSender)
	button.setBody('Halo')
	button.addReply('Ya', 'y1')
	const builtButton = button.build()
	assert.ok(builtButton.messageSecret instanceof Uint8Array && builtButton.messageSecret.length === 32)
	await button.send(B_JID)
	assert.equal(hex(buttonSender.sent[0].protoBytes), hex(builtButton.protoBytes), 'Button: sent bytes equal build() bytes')

	const v2Sender = makeRecordingSender()
	const v2 = new ButtonV2Builder(v2Sender)
	v2.setBody('Pilih satu')
	v2.addButton('Satu', 's1')
	const builtV2 = v2.build()
	await v2.send(B_JID)
	assert.equal(hex(v2Sender.sent[0].protoBytes), hex(builtV2.protoBytes), 'ButtonV2: sent bytes equal build() bytes')

	const carouselSender = makeRecordingSender()
	const cardBuilder = new ButtonBuilder()
	cardBuilder.setImage('https://mmg.whatsapp.net/i.png')
	cardBuilder.setBody('Kartu satu')
	cardBuilder.addReply('Buka', 'k1')
	const carousel = new CarouselBuilder(carouselSender)
	carousel.setBody('Geser')
	carousel.addCard([cardBuilder.toCard()])
	const builtCarousel = carousel.build()
	await carousel.send(B_JID)
	assert.equal(hex(carouselSender.sent[0].protoBytes), hex(builtCarousel.protoBytes), 'Carousel: sent bytes equal build() bytes')

	// Control: a non-biz kind stays secretless and identical too.
	const richSender = makeRecordingSender()
	const rich = new AIRichBuilder(richSender)
	rich.addText('Jawaban kaya')
	const builtRich = rich.build()
	assert.equal(builtRich.messageSecret, undefined)
	await rich.send(B_JID)
	assert.equal(hex(richSender.sent[0].protoBytes), hex(builtRich.protoBytes), 'AIRich: sent bytes equal build() bytes')
})

// ---- identity: HB-649 / SCAN-I1 call site -------------------------------------------------------------

test('HB-649: a conflicting second participant_alt claim never displaces the first mapping', async () => {
	const { port, bus, events, service } = makeStubService()
	const PN = '628333@s.whatsapp.net'
	const LID1 = '111222333@lid'
	const LID2 = '999888777@lid'
	const mappingUpdates = []
	bus.on('lid-mapping.update', ({ mappings }) => mappingUpdates.push(...mappings))

	// First claim: recorded, and announced.
	port.inject(incomingTextNode(PN, 'ALT-1', { participant_alt: LID1 }))
	await waitFor(() => events.upserts.some((m) => m.id === 'ALT-1'), 'first claim message committed')
	assert.equal(port.identity.lidFor(PN), LID1)
	assert.equal(port.identity.pnFor(LID1), PN)
	assert.deepEqual(mappingUpdates, [{ lid: LID1, pn: PN }])

	// Second claim, same PN but a different LID: refused wholesale —
	// the established mapping stands and nothing is announced.
	port.inject(incomingTextNode(PN, 'ALT-2', { participant_alt: LID2 }))
	await waitFor(() => events.upserts.some((m) => m.id === 'ALT-2'), 'second claim message still committed')
	assert.equal(port.identity.lidFor(PN), LID1, 'the first mapping was not displaced')
	assert.equal(port.identity.pnFor(LID2), undefined, 'the conflicting LID gained no mapping')
	assert.equal(mappingUpdates.length, 1, 'a refused claim is not announced as a mapping update')

	// The same conflict from the other direction (sender is the
	// unmapped LID, alt names the already-mapped PN): also refused.
	port.inject(incomingTextNode(LID2, 'ALT-3', { participant_alt: PN }))
	await waitFor(() => events.upserts.some((m) => m.id === 'ALT-3'), 'third claim message still committed')
	assert.equal(port.identity.pnFor(LID2), undefined)
	assert.equal(port.identity.lidFor(PN), LID1)
	assert.equal(mappingUpdates.length, 1)
	service.dispose()
})
