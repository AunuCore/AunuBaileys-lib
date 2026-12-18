// fix309-b-messages.test.mjs — Batch B regression tests for release
// 3.0.9 (messages service + contacts + tracked-send chain):
// - HB-891 add. 1: a tracked write that never settles parks the
//   serialized tracked-send chain forever; a per-dispatch deadline
//   now fails the send with 'session/send-timeout', poisons the
//   session like a failed handoff, and lets the chain move on.
// - HB-556 add. 5: the post-wait lock-set gate ran only when entry
//   resolution FAILED; two pre-link sends that both resolved (under
//   the peer's two address forms) ran concurrently once the link
//   landed mid-flight. The gate now runs for every send, and
//   sendOnce re-validates the target's forms immediately before
//   the frame leaves.
// - HB-737 add. 5: the duplicate-id guard never consulted the
//   device-stripped (bare) form — the same caller id with different
//   content left twice under the device and bare spellings of one
//   peer. Guard candidates (and the retry-receipt lookup) now
//   include the stripped form, and commits are mirrored under it.
// - HB-885 add. 1: the retry-receipt chain was one global serial
//   chain with no bound — a flood from one peer delayed every other
//   peer's legitimate receipt behind the whole backlog. Chains are
//   per-peer now, depth-capped with an observable drop.
// - HB-614 add. 12: a retry receipt carrying a bare <registration>
//   (no <keys>) was ignored entirely; a registration that provably
//   mismatches the stored session's now resets the stale session
//   so the re-send fails with the correct no-session diagnosis
//   (and the peer recovers via its next bundle-carrying receipt).
// - HB-905: no base-key collision guard existed on retry receipts;
//   the stored base key is snapshotted at retry 2; when the series
//   reaches the cap, a snapshot that still matches the stored key
//   resets the session, so the next message starts fresh. The
//   reset is deferred to the cap: v3's send path never fetches a
//   bundle, so resetting mid-loop would fail the remaining
//   re-sends with no-session (HB-533 pins five, then retry-limit).
// - HB-555 facet 3: the group retry cap was charged by SUCCESSFUL
//   re-sends and never reset — a member who recovered five times
//   was refused 'retry-limit' forever. A successful group send
//   now resets the cap for every member it included, so recoveries
//   spaced by genuine traffic never exhaust a lifetime budget,
//   while a burst with no traffic between receipts still caps
//   (HB-555 / MS-004).
// - HB-591 add. 6: onWhatsApp returned one number TWICE when the
//   server answered the same <user> twice; duplicates are skipped.
// - HB-627 add. 1 + HB-621 add. 1 + HB-627 add. 2: the early dedup
//   consulted only in-memory maps, so after a restart a redelivery
//   of an already-committed message reached decryption, failed on
//   the consumed key, and struck/reset a healthy session. The
//   early dedup now also consults the persistent message store.
// - HB-910: the committed-check read the store through get(),
//   which answers retry receipts from the outbound record first —
//   so a peer reusing one of our visible outbound ids shadowed
//   its own inbound record and the redelivery fell through to a
//   decrypt that must fail. The check now reads the inbound side
//   explicitly via store.getInbound(); get() itself is unchanged.
// - HB-910 add. 1: the same shadowing on the SEND side — the
//   duplicate-id guard read through get(), so a re-send with
//   content identical to our outbound record sailed through when
//   both records coexisted under one id. The guard now reads the
//   inbound record explicitly via store.getInbound(). The
//   retry-receipt lookup is deliberately UNCHANGED: a 1:1 receipt
//   names our outbound message by construction (HB-694 pins the
//   re-send), so the handler's re-send replays our stored message
//   via the internal retryResend option, which exempts it from
//   the guard's inbound-collision branch only.
// - HB-910 add. 2: the retry-receipt lookup broke on the first hit
//   in any spelling of the peer chat, so an inbound record under
//   the canonical form shadowed our outbound record under the
//   linked alternate form and the receipt went unanswered. The scan
//   now keeps going until a fromMe record turns up across all
//   spellings; an inbound record is kept only as the fallback, so
//   an inbound-ONLY id is still answered retry-not-found.
//
// Harnesses follow the fix308/fix309-a stub style: TypedBus, a stub
// signal engine over a FakePort, deterministic + offline. The
// client test reuses the fix308-e fake-server rig.
import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
} from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_PEER = '628222'
const C_JID = '628333@s.whatsapp.net'
const C_PEER = '628333'
const G_JID = '120363042421212121@g.us'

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
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : '(no code)')
const outcomeOf = (promise) => promise.then(() => '(resolved)', (err) => codeOf(err))

const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const uintBE = (value, bytes) => {
	const out = new Uint8Array(bytes)
	let remaining = value
	for (let i = bytes - 1; i >= 0; i--) {
		out[i] = remaining & 0xff
		remaining = Math.floor(remaining / 256)
	}

	return out
}

// ---- shared stub rig for the messages service --------------------------------

class StubSignal {
	constructor() {
		this.bundlePeerIds = []
		this.resetPeerIds = []
		this.encryptCalls = []
		this.decryptCalls = 0
		this.decryptGroupCalls = 0
		// peerId -> { registrationId, baseKey } | absent = no session
		this.sessionInfoByPeer = new Map()
		// peerIds whose session is gone: encrypt throws no-session
		// unless the peer is also in rebuildOnEncrypt (the peer's
		// next interaction re-establishes the session, as a fresh
		// bundle or pkmsg would in the real engine).
		this.sessionGone = new Set()
		this.rebuildOnEncrypt = new Set()
		this.encryptGate = undefined
		this.decryptError = undefined
		this.decryptGroupError = undefined
		// ids whose FIRST decrypt returns non-proto bytes (a parse
		// failure) and whose later decrypts throw decrypt-failed
		// (the ratchet key was consumed) — the HB-609 add. 26 rig.
		this.decryptParseFailIds = new Set()
		this.decryptParseFailSeen = new Set()
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
		this.sessionGone.add(peerId)
		this.sessionInfoByPeer.delete(peerId)
	}

	async peerSessionInfo(peerId) {
		return this.sessionInfoByPeer.get(peerId)
	}

	async encryptForPeer(peerId, plaintext) {
		this.encryptCalls.push(peerId)
		if (this.encryptGate !== undefined) {
			await this.encryptGate
		}

		if (this.sessionGone.has(peerId)) {
			if (this.rebuildOnEncrypt.has(peerId)) {
				this.rebuildOnEncrypt.delete(peerId)
				this.sessionGone.delete(peerId)
				this.sessionInfoByPeer.set(peerId, { registrationId: 1111, baseKey: `BASE-${peerId}-REBUILT` })
			} else {
				throw new SignalError('encrypt-failed', 'No session record')
			}
		}

		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(_peerId, _kind, body) {
		this.decryptCalls += 1
		if (this.decryptError !== undefined) {
			throw this.decryptError
		}

		if (body !== undefined) {
			const id = new TextDecoder().decode(body)
			if (this.decryptParseFailIds.has(id)) {
				if (!this.decryptParseFailSeen.has(id)) {
					this.decryptParseFailSeen.add(id)
					return new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0xfb])
				}

				throw new SignalError('decrypt-failed', 'the ratchet state was consumed by the parse attempt')
			}
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle(peerId, bundle) {
		this.bundlePeerIds.push(peerId)
		this.sessionGone.delete(peerId)
		this.sessionInfoByPeer.set(peerId, { registrationId: bundle?.registrationId ?? 0, baseKey: `BASE-${peerId}-BUNDLED` })
	}

	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		this.decryptGroupCalls += 1
		if (this.decryptGroupError !== undefined) {
			throw this.decryptGroupError
		}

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
		// frame lands — but only for nodes the predicate accepts.
		this.trackedGate = undefined
		this.trackedGateFor = undefined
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
		if (this.trackedGate !== undefined && (this.trackedGateFor === undefined || this.trackedGateFor(node))) {
			await this.trackedGate
		}

		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}

	receiptsFor(id) {
		return this.sent.filter((node) => node.tag === 'receipt' && node.attrs.id === id)
	}
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { retryNotFound: [], retryUnresolvable: [], decryptFailure: [], escalation: [], retryOverflow: [], upserts: [] }
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.retry-unresolvable', (event) => events.retryUnresolvable.push(event))
	bus.on('messages.decrypt-failure', (event) => events.decryptFailure.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalation.push(event))
	bus.on('messages.retry-receipt-overflow', (event) => events.retryOverflow.push(event))
	bus.on('messages.upsert', (event) => events.upserts.push(event))
	const store = options.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, store, service }
}

const seedOutbound = (store, chatId, id, text = 'halo') => {
	store.upsert(chatId, { id, chatId, from: SELF, fromMe: true, content: { text }, timestamp: 1_700_000_000_000 })
}

const seedInbound = (store, chatId, id, text = 'inbound') => {
	store.upsert(chatId, { id, chatId, from: B_JID, fromMe: false, content: { text }, timestamp: 1_700_000_000_000 })
}

// ---- HB-556 addendum 5 ---------------------------------------------------------

const PN = '628222222222@s.whatsapp.net'
const LID = '11111111111111@lid'
const text = (value) => ({ extendedText: { text: value } })

// Gated-encrypt rig in the run-2021 probe's shape: both sends park
// inside encryptForPeer until the test releases the gate.
const makeGatedService = () => {
	const signal = new StubSignal()
	let releaseGate
	signal.encryptGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep })
	service.start()
	return { signal, port, store, service, release: () => releaseGate() }
}

test('HB-556 add. 5 control: a second send to the SAME form waits for the first send\u2019s lock', async () => {
	const { signal, port, service, release } = makeGatedService()
	const first = service.send(LID, text('first'), { messageId: 'T0A' })
	const firstOutcome = outcomeOf(first)
	await waitFor(() => signal.encryptCalls.length >= 1, 'first encrypt started')
	const second = service.send(LID, text('second'), { messageId: 'T0B' })
	const secondOutcome = outcomeOf(second)
	await settle(200)
	assert.equal(signal.encryptCalls.length, 1, 'the same-form second send is still waiting on the lock, not encrypting')
	release()
	assert.equal(await firstOutcome, '(resolved)')
	assert.equal(await secondOutcome, '(resolved)')
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 2)
	service.dispose()
})

test('HB-556 add. 5: a link learned mid-flight refuses both pre-link cross-form sends instead of running them concurrently', async () => {
	const { signal, port, service, release } = makeGatedService()
	const first = service.send(LID, text('first'), { messageId: 'T1A' })
	const firstOutcome = outcomeOf(first)
	await waitFor(() => signal.encryptCalls.length >= 1, 'first encrypt started')
	const second = service.send(PN, text('second'), { messageId: 'T1B' })
	const secondOutcome = outcomeOf(second)
	await waitFor(() => signal.encryptCalls.length >= 2, 'second encrypt started (pre-link, the two sends hold different locks)')
	// The link lands while both sends are parked in encrypt.
	port.identity.link(PN, LID)
	release()
	assert.equal(await firstOutcome, 'messages/address-changed')
	assert.equal(await secondOutcome, 'messages/address-changed')
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 0, 'no frame left under a half-locked address set')
	// The host retry locks every form now known and lands.
	await service.send(PN, text('second'), { messageId: 'T1B' })
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 1)
	service.dispose()
})

test('HB-556 add. 5 control: a link known BEFORE the second send keeps the sends serial (add. 1)', async () => {
	const { signal, port, service, release } = makeGatedService()
	port.identity.link(PN, LID)
	const first = service.send(LID, text('first'), { messageId: 'T2A' })
	const firstOutcome = outcomeOf(first)
	await waitFor(() => signal.encryptCalls.length >= 1, 'first encrypt started')
	const second = service.send(PN, text('second'), { messageId: 'T2B' })
	const secondOutcome = outcomeOf(second)
	await settle(200)
	assert.equal(signal.encryptCalls.length, 1, 'the second send waits: the first send locked both forms')
	release()
	assert.equal(await firstOutcome, '(resolved)')
	assert.equal(await secondOutcome, '(resolved)')
	assert.equal(port.sent.filter((node) => node.tag === 'message').length, 2)
	service.dispose()
})

test('HB-556 add. 5: the same id with different content across the two forms can no longer leave twice (HB-737 guard preserved)', async () => {
	const { signal, port, store, service, release } = makeGatedService()
	const first = service.send(LID, text('content-P'), { messageId: 'X' })
	const firstOutcome = outcomeOf(first)
	await waitFor(() => signal.encryptCalls.length >= 1, 'first encrypt started')
	const second = service.send(PN, text('content-Q'), { messageId: 'X' })
	const secondOutcome = outcomeOf(second)
	await waitFor(() => signal.encryptCalls.length >= 2, 'second encrypt started')
	port.identity.link(PN, LID)
	release()
	assert.equal(await firstOutcome, 'messages/address-changed')
	assert.equal(await secondOutcome, 'messages/address-changed')
	assert.equal(port.sent.filter((node) => node.attrs?.id === 'X').length, 0, 'no frame with id X left')
	assert.equal(store.get(LID, 'X'), undefined)
	assert.equal(store.get(PN, 'X'), undefined)
	// One retried send lands exactly one frame under the id.
	await service.send(LID, text('content-P'), { messageId: 'X' })
	assert.equal(port.sent.filter((node) => node.attrs?.id === 'X').length, 1)
	service.dispose()
})

// ---- HB-737 addendum 5 ---------------------------------------------------------

const BARE = '628222222222@s.whatsapp.net'
// Batch 3.0.26 items 164/165: the device suffix must name a
// keyable device (0..255, HB-858 addendum 19) — the old
// :628005 spelling is outside that domain and the send gate
// refuses it before the duplicate guard this test exercises.
const DEVICE = '628222222222:5@s.whatsapp.net'

test('HB-737 add. 5 control: the same form refuses the same id with different content', async () => {
	const { port, service } = makeService()
	await service.send(BARE, text('content-P'), { messageId: 'X' })
	await assert.rejects(service.send(BARE, text('content-Q'), { messageId: 'X' }), (err) => err instanceof KernelError && err.code === 'messages/duplicate-message-id')
	assert.equal(port.sent.filter((node) => node.attrs?.id === 'X').length, 1)
	service.dispose()
})

test('HB-737 add. 5: device form first, then bare — the bare send is refused as a duplicate', async () => {
	const { port, store, service } = makeService()
	await service.send(DEVICE, text('content-P'), { messageId: 'X' })
	assert.ok(store.get(DEVICE, 'X') !== undefined, 'the first send committed under the device form')
	await assert.rejects(service.send(BARE, text('content-Q'), { messageId: 'X' }), (err) => err instanceof KernelError && err.code === 'messages/duplicate-message-id')
	assert.equal(port.sent.filter((node) => node.attrs?.id === 'X').length, 1, 'the second frame never left')
	service.dispose()
})

test('HB-737 add. 5: bare form first, then device — the device send is refused as a duplicate', async () => {
	const { port, store, service } = makeService()
	await service.send(BARE, text('content-P'), { messageId: 'X' })
	assert.ok(store.get(BARE, 'X') !== undefined)
	await assert.rejects(service.send(DEVICE, text('content-Q'), { messageId: 'X' }), (err) => err instanceof KernelError && err.code === 'messages/duplicate-message-id')
	assert.equal(port.sent.filter((node) => node.attrs?.id === 'X').length, 1, 'the second frame never left')
	service.dispose()
})

test('HB-737 add. 5 control: the same id with IDENTICAL content across forms stays a legitimate re-send (HB-533)', async () => {
	const { port, service } = makeService()
	await service.send(DEVICE, text('content-P'), { messageId: 'X' })
	await service.send(BARE, text('content-P'), { messageId: 'X' })
	assert.equal(port.sent.filter((node) => node.attrs?.id === 'X').length, 2)
	service.dispose()
})

// ---- HB-885 addendum 1 ---------------------------------------------------------

test('HB-885 add. 1: a gated retry flood from one peer does not delay another peer\u2019s legitimate receipt', async () => {
	const { port, store, service } = makeService()
	for (let i = 0; i < 20; i++) {
		seedOutbound(store, B_JID, `FB-${i}`)
	}

	seedOutbound(store, C_JID, 'LC-1')
	// Every re-send to the flooding peer blocks on the wire.
	let releaseGate
	port.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	port.trackedGateFor = (node) => node.attrs.to === B_JID
	for (let i = 0; i < 20; i++) {
		port.inject({ tag: 'receipt', attrs: { from: B_JID, id: `FB-${i}`, type: 'retry' } })
	}

	await settle(30)
	port.inject({ tag: 'receipt', attrs: { from: C_JID, id: 'LC-1', type: 'retry' } })
	await settle(300)
	assert.equal(port.messagesTo(C_JID).length, 1, 'the legitimate peer\u2019s re-send left immediately, not behind the flood')
	assert.equal(port.messagesTo(B_JID).length, 0, 'the flood\u2019s first re-send is still gated on the wire')
	releaseGate()
	await waitFor(() => port.messagesTo(B_JID).length === 20, 'the flood drains once the wire unblocks')
	service.dispose()
})

test('HB-885 add. 1: a peer chain at its depth cap drops further receipts observably, other peers unaffected', async () => {
	const { events, port, store, service } = makeService()
	for (let i = 0; i < 505; i++) {
		seedOutbound(store, B_JID, `FB-${i}`)
	}

	seedOutbound(store, C_JID, 'LC-1')
	let releaseGate
	port.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	port.trackedGateFor = (node) => node.attrs.to === B_JID
	// Synchronous burst: the first receipt's handler parks on the
	// gated wire, the next 499 queue, and every receipt past the
	// per-peer depth cap (500) is dropped on the overflow event.
	for (let i = 0; i < 505; i++) {
		port.inject({ tag: 'receipt', attrs: { from: B_JID, id: `FB-${i}`, type: 'retry' } })
	}

	assert.equal(events.retryOverflow.length, 5, 'receipts past the cap were dropped observably')
	assert.equal(events.retryOverflow[0].code, 'messages/retry-receipt-queue-full')
	port.inject({ tag: 'receipt', attrs: { from: C_JID, id: 'LC-1', type: 'retry' } })
	await waitFor(() => port.messagesTo(C_JID).length === 1, 'the other peer\u2019s receipt was answered during the flood')
	releaseGate()
	service.dispose()
	await settle(30)
})

// ---- HB-614 addendum 12 --------------------------------------------------------

const bundleChildren = () => [
	{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
	{ tag: 'identity', attrs: {}, content: pub33(21) },
	{
		tag: 'skey',
		attrs: {},
		content: [
			{ tag: 'id', attrs: {}, content: uintBE(1, 3) },
			{ tag: 'value', attrs: {}, content: pub33(22) },
			{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(23) }
		]
	}
]
const retryReceipt = (from, id, children) => ({ tag: 'receipt', attrs: { from, id, type: 'retry' }, ...(children !== undefined ? { content: children } : {}) })
const regOnlyChildren = (registrationId) => [{ tag: 'registration', attrs: {}, content: uintBE(registrationId, 4) }]
const bundleChildrenWithReg = (registrationId) => [
	{ tag: 'keys', attrs: {}, content: bundleChildren() },
	{ tag: 'registration', attrs: {}, content: uintBE(registrationId, 4) }
]

test('HB-614 add. 12: a bare <registration> that mismatches the stored session resets it; the peer then recovers via a bundle receipt', async () => {
	const { events, port, signal, store, service } = makeService()
	seedOutbound(store, B_JID, 'm1')
	// The stored session was established under registration 1111;
	// the reinstalled peer now stamps 9999.
	signal.sessionInfoByPeer.set(`${B_PEER}.0`, { registrationId: 1111, baseKey: 'BASE-B-OLD' })

	port.inject(retryReceipt(B_JID, 'm1', regOnlyChildren(9999)))
	await waitFor(() => events.retryUnresolvable.length === 1, 'the first receipt answered with the no-session diagnosis')
	// HB-1045: one reset event deletes both session candidates.
	assert.deepEqual(signal.resetPeerIds, [`${B_PEER}.0`, `${B_PEER}.1`], 'the stale session was reset exactly once')
	assert.equal(port.messagesTo(B_JID).length, 0, 'no re-send left under the stale session')

	// A second identical receipt: the session is already gone, so
	// there is nothing to reset — and the cap is still not burned
	// (the pre-send failure rolls the charge back).
	port.inject(retryReceipt(B_JID, 'm1', regOnlyChildren(9999)))
	await waitFor(() => events.retryUnresolvable.length === 2, 'the second receipt answered the same way')
	assert.deepEqual(signal.resetPeerIds, [`${B_PEER}.0`, `${B_PEER}.1`], 'no second reset: no stored session remains to reset')
	assert.equal(port.messagesTo(B_JID).length, 0)

	// The peer's next receipt carries its fresh bundle: it is
	// injected and the re-send finally leaves — the peer is not
	// locked out by the earlier reset.
	port.inject(retryReceipt(B_JID, 'm1', bundleChildrenWithReg(9999)))
	await waitFor(() => port.messagesTo(B_JID).length === 1, 'the bundle-carrying receipt was answered with a re-send')
	assert.deepEqual(signal.bundlePeerIds, [`${B_PEER}.0`], 'the fresh bundle was injected')
	assert.deepEqual(signal.resetPeerIds, [`${B_PEER}.0`, `${B_PEER}.1`], 'the bundle path never resets')
	service.dispose()
})

test('HB-614 add. 12 controls: a matching registration, a stored registration of 0, and a bundle receipt never reset', async () => {
	const { port, signal, store, service } = makeService()
	seedOutbound(store, B_JID, 'm1')
	seedOutbound(store, B_JID, 'm2')
	seedOutbound(store, B_JID, 'm3')

	// Matching registration: ordinary re-send, no reset.
	signal.sessionInfoByPeer.set(`${B_PEER}.0`, { registrationId: 1111, baseKey: 'BASE-B-1' })
	port.inject(retryReceipt(B_JID, 'm1', regOnlyChildren(1111)))
	await waitFor(() => port.messagesTo(B_JID).length === 1, 'matching registration re-sent')
	assert.deepEqual(signal.resetPeerIds, [])

	// Stored registration 0 is "unknown", not a mismatch.
	signal.sessionInfoByPeer.set(`${B_PEER}.0`, { registrationId: 0, baseKey: 'BASE-B-1' })
	port.inject(retryReceipt(B_JID, 'm2', regOnlyChildren(9999)))
	await waitFor(() => port.messagesTo(B_JID).length === 2, 'zero stored registration re-sent')
	assert.deepEqual(signal.resetPeerIds, [])

	// A receipt WITH a bundle rebuilds through the bundle path.
	signal.sessionInfoByPeer.set(`${B_PEER}.0`, { registrationId: 1111, baseKey: 'BASE-B-1' })
	port.inject(retryReceipt(B_JID, 'm3', bundleChildrenWithReg(9999)))
	await waitFor(() => port.messagesTo(B_JID).length === 3, 'bundle receipt re-sent')
	assert.deepEqual(signal.resetPeerIds, [])
	assert.deepEqual(signal.bundlePeerIds, [`${B_PEER}.0`])
	service.dispose()
})

// ---- HB-905 --------------------------------------------------------------------

test('HB-905: an unchanged base key across the retry loop resets the session when the cap is reached', async () => {
	const { events, port, signal, store, service } = makeService()
	seedOutbound(store, B_JID, 'm4')
	signal.sessionInfoByPeer.set(`${B_PEER}.0`, { registrationId: 1111, baseKey: 'BASE-B-1' })

	// All five re-sends leave under the same base key — the reset
	// must NOT fire mid-loop: v3 never fetches a bundle on the
	// send path, so a reset here would fail the remaining
	// re-sends with no-session (HB-533 pins five, then
	// retry-limit).
	for (let i = 0; i < 5; i++) {
		port.inject(retryReceipt(B_JID, 'm4'))
		await waitFor(() => port.messagesTo(B_JID).length === i + 1, `re-send ${i + 1} left`)
	}

	assert.deepEqual(signal.resetPeerIds, [], 'no reset while the loop is still running')
	// The sixth receipt hits the cap — and the loop is over, so
	// the unchanged base key finally resets the session: the
	// next message to this peer starts fresh instead of re-using
	// the diverged ratchet.
	port.inject(retryReceipt(B_JID, 'm4'))
	await waitFor(() => events.retryNotFound.some((event) => event.reason === 'retry-limit'), 'the sixth receipt hit the cap')
	assert.equal(port.messagesTo(B_JID).length, 5)
	assert.deepEqual(signal.resetPeerIds, [`${B_PEER}.0`], 'exactly one reset, at the cap')
	// A seventh receipt is still refused, but the reset does not
	// re-arm inside the same series.
	port.inject(retryReceipt(B_JID, 'm4'))
	await settle(50)
	assert.deepEqual(signal.resetPeerIds, [`${B_PEER}.0`], 'the reset did not re-arm inside the same series')
	service.dispose()
})

test('HB-905 control: a base key that CHANGES between retries (a genuine rebuild) never resets', async () => {
	const { events, port, signal, store, service } = makeService()
	seedOutbound(store, C_JID, 'mc')
	signal.sessionInfoByPeer.set(`${C_PEER}.0`, { registrationId: 1111, baseKey: 'BASE-C-1' })
	port.inject(retryReceipt(C_JID, 'mc'))
	await waitFor(() => port.messagesTo(C_JID).length === 1, 'first re-send left')
	port.inject(retryReceipt(C_JID, 'mc'))
	await waitFor(() => port.messagesTo(C_JID).length === 2, 'second re-send left (snapshot taken)')
	// The peer genuinely rebuilt before the third receipt: the
	// stored base key is new, so the cap-exhaustion reset must
	// not fire.
	signal.sessionInfoByPeer.set(`${C_PEER}.0`, { registrationId: 1111, baseKey: 'BASE-C-2' })
	for (let i = 3; i <= 5; i++) {
		port.inject(retryReceipt(C_JID, 'mc'))
		await waitFor(() => port.messagesTo(C_JID).length === i, `re-send ${i} left`)
	}

	port.inject(retryReceipt(C_JID, 'mc'))
	await waitFor(() => events.retryNotFound.some((event) => event.reason === 'retry-limit'), 'the sixth receipt hit the cap')
	assert.deepEqual(signal.resetPeerIds, [], 'a rebuilt session is never reset')
	service.dispose()
})

// ---- HB-555 facet 3 --------------------------------------------------------------

test('HB-555 facet 3: recoveries spaced by genuine group traffic never exhaust the retry cap', async () => {
	const { events, port, service } = makeService()
	await service.send(G_JID, { text: 'group-m1' }, { groupMembers: [B_JID] })
	const groupFrame = port.messagesTo(G_JID)[0]
	assert.ok(groupFrame, 'the group frame left')
	const distToB = () => port.messagesTo(B_JID).length
	assert.equal(distToB(), 1, 'the initial distribution was delivered')

	// Seven genuine recoveries, each followed by a fresh group
	// message to the same group (the run-2064 probe's control):
	// the traffic resets the member's cap, so the sixth and
	// seventh recoveries are still answered instead of refused
	// 'retry-limit' — while a burst with no traffic between
	// receipts still spends the cap (HB-555 / MS-004).
	for (let round = 1; round <= 7; round++) {
		port.inject({ tag: 'receipt', attrs: { from: G_JID, participant: B_JID, id: groupFrame.attrs.id, type: 'retry' } })
		await waitFor(() => distToB() === 1 + round, `recovery ${round} answered with a distribution`)
		await service.send(G_JID, { text: `group-control-${round}` }, { groupMembers: [B_JID] })
	}

	assert.equal(events.retryNotFound.length, 0, 'no recovery was ever refused')
	service.dispose()
})

// ---- HB-591 addendum 6 -----------------------------------------------------------

const cNode = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class ContactsFakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: SELF } }
	}
}

const usyncAnswer = (users) => cNode('iq', { type: 'result' }, [cNode('usync', {}, [cNode('list', {}, users)])])
const userEntry = (jid, type, textValue) => cNode('user', { jid }, [cNode('contact', { type }, textValue)])

test('HB-591 add. 6: a number the server answers TWICE is returned exactly once', async () => {
	const port = new ContactsFakePort()
	port.responder = () =>
		usyncAnswer([userEntry('628111@s.whatsapp.net', 'in', '+628111'), userEntry('628111@s.whatsapp.net', 'in', '+628111')])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628111'])
	assert.deepEqual(results, [{ jid: '628111@s.whatsapp.net', exists: true }])
})

test('HB-591 add. 6 control: distinct answers still return one result each', async () => {
	const port = new ContactsFakePort()
	port.responder = () =>
		usyncAnswer([userEntry('628111@s.whatsapp.net', 'in', '+628111'), userEntry('628222@s.whatsapp.net', 'out', '+628222')])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628111', '628222'])
	assert.deepEqual(results, [
		{ jid: '628111@s.whatsapp.net', exists: true },
		{ jid: '628222@s.whatsapp.net', exists: false }
	])
})

// ---- restart-durable dedup: HB-627 add. 1 + HB-621 add. 1 + HB-627 add. 2 -------
//
// Each variant runs the restart scenario: a first service instance
// commits the message; a SECOND instance over the SAME store (fresh
// in-memory dedup, a signal stub whose decrypt now fails the way a
// consumed key fails) receives the redelivery. With the fix the
// redelivery is recognised from the durable store: no decrypt is
// attempted, no failure is counted, no escalation fires, and the
// delivery receipt is re-sent.

const incomingStanza = (attrs, encType, body = new Uint8Array([7, 7, 7])) => ({
	tag: 'message',
	attrs: { type: 'text', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: encType }, content: body }]
})

const runRestartScenario = async (stanza, countersOf) => {
	const store = new MemoryMessageStore()
	const first = makeService({ store })
	first.port.inject(stanza)
	await waitFor(() => first.events.upserts.length === 1, 'the first instance committed the message')
	first.service.dispose()

	const second = makeService({ store })
	second.signal.decryptError = new SignalError('decrypt-failed', 'stub: the key was already consumed')
	second.signal.decryptGroupError = new SignalError('decrypt-failed', 'stub: the sender-key iteration was already consumed')
	return { first, second, countersOf }
}

test('HB-627 add. 1: a committed 1:1 ratchet (msg) message redelivered after a restart is deduped from the store, not struck', async () => {
	const stanza = incomingStanza({ from: B_JID, id: 'RST-MSG-1' }, 'msg')
	const { second } = await runRestartScenario(stanza)
	for (let i = 0; i < 3; i++) {
		second.port.inject(stanza)
	}

	await waitFor(() => second.port.receiptsFor('RST-MSG-1').length === 1, 'the first post-restart redelivery re-sent its delivery receipt')
	await settle()
	assert.equal(second.port.receiptsFor('RST-MSG-1').length, 1, 'HB-561 add. 1: later redeliveries draw no duplicate receipt once one is confirmed')
	assert.equal(second.signal.decryptCalls, 0, 'decryption was never attempted on the redeliveries')
	assert.equal(second.events.decryptFailure.length, 0, 'no decrypt failure was counted')
	assert.equal(second.events.escalation.length, 0, 'no escalation fired')
	assert.deepEqual(second.signal.resetPeerIds, [], 'the healthy session was never reset')
	second.service.dispose()
})

test('HB-621 add. 1: a committed 1:1 pre-key (pkmsg) message redelivered after a restart is deduped from the store, not struck', async () => {
	const stanza = incomingStanza({ from: B_JID, id: 'RST-PK-1' }, 'pkmsg')
	const { second } = await runRestartScenario(stanza)
	for (let i = 0; i < 3; i++) {
		second.port.inject(stanza)
	}

	await waitFor(() => second.port.receiptsFor('RST-PK-1').length === 1, 'the first post-restart redelivery re-sent its delivery receipt')
	await settle()
	assert.equal(second.port.receiptsFor('RST-PK-1').length, 1, 'HB-561 add. 1: later redeliveries draw no duplicate receipt once one is confirmed')
	assert.equal(second.signal.decryptCalls, 0, 'decryption was never attempted on the redeliveries')
	assert.equal(second.events.decryptFailure.length, 0, 'no decrypt failure was counted')
	assert.equal(second.events.escalation.length, 0, 'no escalation fired')
	assert.deepEqual(second.signal.resetPeerIds, [], 'the healthy session was never reset')
	second.service.dispose()
})

test('HB-627 add. 2: a committed group message redelivered after a restart is deduped from the store, with no spurious failure events', async () => {
	const stanza = incomingStanza({ from: G_JID, participant: B_JID, id: 'RST-GRP-1' }, 'skmsg')
	const { second } = await runRestartScenario(stanza)
	for (let i = 0; i < 2; i++) {
		second.port.inject(stanza)
	}

	await waitFor(() => second.port.receiptsFor('RST-GRP-1').length === 1, 'the first post-restart redelivery re-sent its delivery receipt')
	await settle()
	assert.equal(second.port.receiptsFor('RST-GRP-1').length, 1, 'HB-561 add. 1: later redeliveries draw no duplicate receipt once one is confirmed')
	assert.equal(second.signal.decryptGroupCalls, 0, 'group decryption was never attempted on the redeliveries')
	assert.equal(second.events.decryptFailure.length, 0, 'no spurious decrypt failure was emitted')
	assert.equal(second.events.escalation.length, 0, 'no spurious escalation was emitted')
	second.service.dispose()
})

// ---- HB-910: colliding id shadowing in the post-restart committed-check ----
//
// MemoryMessageStore.get() answers retry receipts from the outbound
// record first, so when a peer reuses one of our visible outbound ids
// (the HB-694 premise) the inbound record under the same id is
// shadowed there — and the committed-check only accepted a record
// that get() returned, so the redelivery fell through to a decrypt
// that must fail on the consumed key, striking and (at the third
// redelivery) resetting a healthy session. The check now reads the
// inbound side explicitly via store.getInbound(); get() itself is
// unchanged, so retry receipts still answer from the outbound record.

test('HB-910: a committed 1:1 message whose id collides with our outbound record is deduped after a restart, not struck', async () => {
	const store = new MemoryMessageStore()
	seedOutbound(store, B_JID, 'RST-COLLIDE-1')
	const stanza = incomingStanza({ from: B_JID, id: 'RST-COLLIDE-1' }, 'msg')
	const first = makeService({ store })
	first.port.inject(stanza)
	await waitFor(() => first.events.upserts.length === 1, 'the first instance committed the colliding inbound message')
	assert.equal(store.get(B_JID, 'RST-COLLIDE-1')?.fromMe, true, 'get() still answers the outbound record first (retry-receipt behaviour unchanged)')
	assert.equal(store.getInbound(B_JID, 'RST-COLLIDE-1')?.fromMe, false, 'the inbound record is reachable through the direction-aware lookup')
	first.service.dispose()

	const second = makeService({ store })
	second.signal.decryptError = new SignalError('decrypt-failed', 'stub: the key was already consumed')
	for (let i = 0; i < 3; i++) {
		second.port.inject(stanza)
	}

	await waitFor(() => second.port.receiptsFor('RST-COLLIDE-1').length === 1, 'the first post-restart redelivery re-sent its delivery receipt')
	await settle()
	assert.equal(second.port.receiptsFor('RST-COLLIDE-1').length, 1, 'HB-561 add. 1: later redeliveries draw no duplicate receipt once one is confirmed')
	assert.equal(second.signal.decryptCalls, 0, 'decryption was never attempted on the redeliveries')
	assert.equal(second.events.decryptFailure.length, 0, 'no decrypt failure was counted')
	assert.equal(second.events.escalation.length, 0, 'no escalation fired')
	assert.deepEqual(second.signal.resetPeerIds, [], 'the healthy session was never reset')
	second.service.dispose()
})

test('HB-910 control: a host store without getInbound still dedupes a non-colliding redelivery through the get() fallback', async () => {
	const inner = new MemoryMessageStore()
	const plainStore = { upsert: (chatId, message) => inner.upsert(chatId, message), get: (chatId, id) => inner.get(chatId, id) }
	const stanza = incomingStanza({ from: B_JID, id: 'RST-FALLBACK-1' }, 'msg')
	const first = makeService({ store: plainStore })
	first.port.inject(stanza)
	await waitFor(() => first.events.upserts.length === 1, 'the first instance committed the message')
	first.service.dispose()

	const second = makeService({ store: plainStore })
	second.signal.decryptError = new SignalError('decrypt-failed', 'stub: the key was already consumed')
	for (let i = 0; i < 3; i++) {
		second.port.inject(stanza)
	}

	await waitFor(() => second.port.receiptsFor('RST-FALLBACK-1').length === 1, 'the first post-restart redelivery re-sent its delivery receipt')
	await settle()
	assert.equal(second.port.receiptsFor('RST-FALLBACK-1').length, 1, 'HB-561 add. 1: later redeliveries draw no duplicate receipt once one is confirmed')
	assert.equal(second.signal.decryptCalls, 0, 'decryption was never attempted on the redeliveries')
	assert.equal(second.events.decryptFailure.length, 0, 'no decrypt failure was counted')
	assert.equal(second.events.escalation.length, 0, 'no escalation fired')
	second.service.dispose()
})

// ---- HB-910 addendum 1: send-side guard + retry-receipt answer blind to the inbound record ----
//
// MemoryMessageStore.get() answers from the outbound record first, so
// when a peer reuses one of our visible outbound ids for their own
// message (the HB-694 premise) both records coexist under one id and
// the send-side duplicate-id guard never saw the peer's record: a
// re-send with content identical to our outbound record sailed
// through the HB-533 legitimate-re-send shape and its frame left
// under an id the peer already used — the peer's dedup may drop it,
// a silent send loss the caller is told succeeded. The guard now
// reads the inbound record explicitly via store.getInbound().
// One exception: a retry-receipt re-send replays OUR OWN stored
// message at the peer's explicit request — it does not mint a new
// send under the id, and the receipt by construction names our
// message (a peer never asks us to re-send a message it authored),
// so it bypasses the inbound-collision branch via the internal
// retryResend option (HB-694 pins the re-send). The receipt
// lookup itself is unchanged: it answers from the outbound record
// (get() out-first) for a colliding id, and not-found for an
// inbound-ONLY id. get() itself is unchanged.
// HB-910 addendum 2: the receipt lookup DID change after all —
// only its stopping rule. It used to break on the first hit in any
// spelling of the peer chat, so an inbound record under the
// canonical form shadowed our outbound record under the linked
// alternate form and the receipt went unanswered. The scan now
// keeps going until a fromMe record turns up across all spellings;
// an inbound record is kept only as the fallback, so an
// inbound-ONLY id is still answered retry-not-found.

test('HB-910 add. 1: a re-send whose id collides with BOTH records is refused inbound-id-collision, no frame leaves', async () => {
	const { port, store, service } = makeService()
	await service.send(B_JID, text('outbound-collide'), { messageId: 'COLLIDE-1' })
	seedInbound(store, B_JID, 'COLLIDE-1', 'inbound-collide')
	assert.equal(store.get(B_JID, 'COLLIDE-1')?.fromMe, true, 'get() still answers the outbound record first (retry-receipt behaviour for pure ids unchanged)')
	assert.equal(store.getInbound(B_JID, 'COLLIDE-1')?.fromMe, false, 'the inbound record is reachable through the direction-aware lookup')
	await assert.rejects(service.send(B_JID, text('outbound-collide'), { messageId: 'COLLIDE-1' }), (err) => err instanceof KernelError && err.code === 'messages/inbound-id-collision')
	assert.equal(port.messagesTo(B_JID).length, 1, 'no second frame left under the colliding id')
	service.dispose()
})

test('HB-910 add. 1 control: an id colliding with an inbound-ONLY record is still refused (HB-737 add. 4)', async () => {
	const { port, store, service } = makeService()
	seedInbound(store, B_JID, 'INONLY-1')
	await assert.rejects(service.send(B_JID, text('attempt'), { messageId: 'INONLY-1' }), (err) => err instanceof KernelError && err.code === 'messages/inbound-id-collision')
	assert.equal(port.messagesTo(B_JID).length, 0, 'no frame left for the refused id')
	service.dispose()
})

test('HB-910 add. 1 control: a clean re-send with identical content still resolves (HB-533)', async () => {
	const { port, service } = makeService()
	await service.send(B_JID, text('clean-first'), { messageId: 'CLEAN-1' })
	await service.send(B_JID, text('clean-first'), { messageId: 'CLEAN-1' })
	assert.equal(port.messagesTo(B_JID).length, 2, 'the legitimate re-send still leaves twice')
	service.dispose()
})

test('HB-910 add. 1: a retry receipt for a colliding id is still answered with a re-send of OUR message (HB-694)', async () => {
	const { events, port, signal, store, service } = makeService()
	signal.sessionInfoByPeer.set(`${B_PEER}.0`, { registrationId: 1111, baseKey: 'BASE-B-1' })
	await service.send(B_JID, text('outbound-collide'), { messageId: 'COLLIDE-1' })
	seedInbound(store, B_JID, 'COLLIDE-1', 'inbound-collide')
	port.inject(retryReceipt(B_JID, 'COLLIDE-1'))
	await waitFor(() => port.messagesTo(B_JID).length === 2, 'the colliding receipt was answered with a re-send of our message')
	assert.equal(events.retryNotFound.length, 0, 'the receipt was not refused: it names our message by construction (HB-694)')
	service.dispose()
})

test('HB-910 add. 1 control: a retry receipt for an inbound-ONLY id is answered retry-not-found', async () => {
	const { events, port, store, service } = makeService()
	seedInbound(store, B_JID, 'INONLY-1')
	port.inject(retryReceipt(B_JID, 'INONLY-1'))
	await waitFor(() => events.retryNotFound.length === 1, 'the inbound-only receipt was answered retry-not-found')
	assert.equal(port.messagesTo(B_JID).length, 0, 'no re-send left for the inbound-only id')
	service.dispose()
})

// ---- HB-910 addendum 2: cross-form receipt lookup stops at the inbound record ----
//
// The receipt lookup broke on the first hit in any spelling of the
// peer chat, so an inbound record under the canonical PN form
// shadowed our outbound record under the linked LID form: the
// receipt went unanswered (retry-not-found) even though our message
// was in the store. The scan now keeps going until a fromMe record
// turns up across all spellings; an inbound record is kept only as
// the fallback. Mirrors the parent adjudication probe of run-2091
// (T1 cross-form, C1 outbound-only alternate form, C2 inbound-only,
// C3 same-chat).

test('HB-910 add. 2: a retry receipt for a cross-form colliding id is answered from the outbound record under the linked alternate form', async () => {
	const { events, port, signal, store, service } = makeService()
	port.identity.link(PN, LID)
	signal.sessionInfoByPeer.set('628222222222', { registrationId: 1111, baseKey: 'BASE-PN-1' })
	seedInbound(store, PN, 'X-910-A2', 'inbound-canonical')
	seedOutbound(store, LID, 'X-910-A2', 'outbound-alternate')
	port.inject(retryReceipt(PN, 'X-910-A2'))
	await waitFor(() => port.messagesTo(LID).length === 1, 'the cross-form receipt was answered with a re-send of our message')
	assert.equal(events.retryNotFound.length, 0, 'the receipt was not refused: our outbound record exists under the linked form')
	assert.equal(port.messagesTo(PN).length, 0, 'no re-send left under the canonical form: the record lives under the alternate form')
	service.dispose()
})

test('HB-910 add. 2 control: a receipt for an outbound-ONLY id under the linked alternate form is still answered', async () => {
	const { events, port, signal, store, service } = makeService()
	port.identity.link(PN, LID)
	signal.sessionInfoByPeer.set('628222222222', { registrationId: 1111, baseKey: 'BASE-PN-1' })
	seedOutbound(store, LID, 'Y-910-A2', 'outbound-alternate')
	port.inject(retryReceipt(PN, 'Y-910-A2'))
	await waitFor(() => port.messagesTo(LID).length === 1, 'the alternate-form receipt was answered with a re-send of our message')
	assert.equal(events.retryNotFound.length, 0)
	service.dispose()
})

test('HB-910 add. 2 control: a receipt for an inbound-ONLY id stays retry-not-found even with the link present', async () => {
	const { events, port, store, service } = makeService()
	port.identity.link(PN, LID)
	seedInbound(store, PN, 'Z-910-A2', 'inbound-canonical')
	port.inject(retryReceipt(PN, 'Z-910-A2'))
	await waitFor(() => events.retryNotFound.length === 1, 'the inbound-only receipt was answered retry-not-found')
	assert.equal(port.messagesTo(PN).length, 0, 'no re-send left under the canonical form')
	assert.equal(port.messagesTo(LID).length, 0, 'no re-send left under the linked form either')
	service.dispose()
})

test('HB-910 add. 2 control: a same-chat colliding id is still answered from our record (HB-694)', async () => {
	const { events, port, signal, store, service } = makeService()
	port.identity.link(PN, LID)
	signal.sessionInfoByPeer.set('628222222222', { registrationId: 1111, baseKey: 'BASE-PN-1' })
	seedOutbound(store, PN, 'W-910-A2', 'outbound-same-chat')
	seedInbound(store, PN, 'W-910-A2', 'inbound-same-chat')
	port.inject(retryReceipt(PN, 'W-910-A2'))
	await waitFor(() => port.messagesTo(PN).length === 1, 'the same-chat receipt was answered with a re-send of our message')
	assert.equal(events.retryNotFound.length, 0, 'the receipt was not refused: it names our message by construction (HB-694)')
	service.dispose()
})

// ---- peerSessionInfo on the real engine (port for HB-614 add. 12 + HB-905) ----

const engineBundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

test('HB-614 add. 12 / HB-905 port: peerSessionInfo reports the stored session\u2019s registration id and base key, and nothing after a reset', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(await a.peerSessionInfo('628222'), undefined, 'no session stored yet')
	await a.processPeerBundle('628222', await engineBundleFor(b))
	const info = await a.peerSessionInfo('628222')
	assert.ok(info !== undefined, 'the stored session answers introspection')
	assert.equal(info.registrationId, await b.registrationId(), 'the registration id is the peer\u2019s own')
	assert.equal(typeof info.baseKey, 'string')
	assert.ok(info.baseKey.length > 0, 'the base key is reported')
	await a.resetPeer('628222')
	assert.equal(await a.peerSessionInfo('628222'), undefined, 'after a reset there is no session to introspect')
})

// ---- HB-891 addendum 1 (client tracked-send chain) -----------------------------
//
// Rig copied from fix308-e-client.test.mjs: a FakeTransport speaking
// to a real NoiseResponder, with scripted tracked writes.

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		script: (node) => node,
		// Tracked-send behaviour: undefined leaves sendTracked
		// absent (facade fallback), 'settle' writes through send(),
		// 'scripted' hands the test one deferred per call.
		tracked: undefined
	}
}

class FakeTransport {
	constructor(rig, stats = {}) {
		this.rig = rig
		this.stats = stats
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({
			identity: rig.serverIdentity,
			prologue: STREAM_HEADER,
			certChain: rig.certChain
		})
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		this.closeEventFired = false
		this.trackedCalls = []
		this.trackedDeferreds = []
		if (rig.tracked === 'settle') {
			this.sendTracked = async (data) => {
				this.send(data)
			}
		} else if (rig.tracked === 'scripted') {
			this.sendTracked = (data) => {
				this.trackedCalls.push(data)
				let resolve
				let reject
				const promise = new Promise((res, rej) => {
					resolve = res
					reject = rej
				})
				this.trackedDeferreds.push({ resolve, reject })
				return promise
			}
		}
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	/** Settle scripted tracked write `index` as a confirmed socket write. */
	confirmTracked(index) {
		this.send(this.trackedCalls[index])
		this.trackedDeferreds[index].resolve()
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	async close() {
		this.stats.closeCalls = (this.stats.closeCalls ?? 0) + 1
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		setTimeout(() => {
			if (this.closeEventFired) {
				return
			}

			this.closeEventFired = true
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		}, 0)
	}

	dispose() {
		this.stats.disposeCalls = (this.stats.disposeCalls ?? 0) + 1
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const makeClient = (rig, extra = {}) => {
	const holder = { transport: undefined, stats: {} }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new FakeTransport(rig, holder.stats)
			return holder.transport
		},
		reconnect: { enabled: true, backoff: { baseMs: 20, factor: 1, maxMs: 50 } },
		...extra
	})
	return { client, holder }
}

const waitForClient = async (condition, timeoutMs = 3000) => {
	const deadline = Date.now() + (typeof timeoutMs === 'number' ? timeoutMs : 3000)
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`waitForClient timed out${typeof timeoutMs === 'string' ? ` waiting for ${timeoutMs}` : ''}`)
}

// The registered-state entry point kicks a pre-key replenishment
// pass whose count query is itself a wire frame: a tracked send
// issued before that pass settles would park in FRONT of the
// query's frame and desync the Noise counters when the query
// leaves (the HB-891 main facet, healing itself by teardown before
// the deadline under test can fire). Tests that park a tracked
// write therefore wait for the pass first, exactly like the
// run-2013 probe did ('prekeys=uploaded' before its sends).
const watchPrekeyPass = (client) => {
	let seen = false
	const off = client.events.on('prekeys.upload', () => {
		seen = true
	})
	return async () => {
		// Pair-proof minting (HB-625 addendum 19) makes the
		// pass proof-bound; the deadline clears the mint, the
		// assertion still proves the pass settled.
		const deadline = Date.now() + 30000
		while (!seen && Date.now() < deadline) {
			await sleep(5)
		}

		off()
		assert.ok(seen, 'the post-connect pre-key pass settled')
	}
}

test('HB-891 add. 1: a tracked write that never settles times out, the queued send behind it settles, and the session recovers on reconnect', async () => {
	const rig = makeRig()
	rig.tracked = 'scripted'
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), sendTimeoutMs: 150 })
	try {
		const awaitPrekeyPass = watchPrekeyPass(client)
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await awaitPrekeyPass()
		const first = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891t-a', type: 'get' } })
		const second = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891t-b', type: 'get' } })
		const firstOutcome = outcomeOf(first)
		const secondOutcome = outcomeOf(second)
		await waitForClient(() => holder.transport.trackedCalls.length >= 1, 'the first write was handed off')
		// The write is never confirmed: without the deadline both
		// sends would still be pending seconds later (the run-2013
		// probe observed them pending at +1030 ms).
		assert.equal(await firstOutcome, 'session/send-timeout')
		const secondCode = await secondOutcome
		assert.ok(
			secondCode === 'session/transport-closed' || secondCode === 'session/session-poisoned',
			`the queued send settled with a structured session error, got ${secondCode}`
		)
		// Recovery: the poison's failure close runs the re-handshake;
		// on a healthy transport the next tracked send lands.
		rig.tracked = 'settle'
		await waitForClient(() => rig.connectCount >= 2 && client.session.state() === 'registered', 'the session reconnected')
		await client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891t-c', type: 'get' } })
		assert.ok(
			rig.receivedPlain.some((entry) => entry.attrs?.id === 'hb891t-c'),
			'the post-recovery send reached the rig'
		)
	} finally {
		await client.end()
	}
})

test('HB-891 add. 1 control: a slow write that settles before the deadline resolves normally', async () => {
	const rig = makeRig()
	rig.tracked = 'scripted'
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), sendTimeoutMs: 5_000 })
	try {
		const awaitPrekeyPass = watchPrekeyPass(client)
		await client.connect()
		await awaitPrekeyPass()
		const first = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891t-slow', type: 'get' } })
		const firstOutcome = outcomeOf(first)
		await waitForClient(() => holder.transport.trackedCalls.length >= 1, 'the write was handed off')
		await sleep(60)
		holder.transport.confirmTracked(0)
		assert.equal(await firstOutcome, '(resolved)')
	} finally {
		await client.end()
	}
})

test('HB-891 add. 1 control: healthy tracked sends are unaffected by the deadline', async () => {
	const rig = makeRig()
	rig.tracked = 'settle'
	const { client } = makeClient(rig, { initialCreds: registeredRaw(), sendTimeoutMs: 150 })
	try {
		const awaitPrekeyPass = watchPrekeyPass(client)
		await client.connect()
		await awaitPrekeyPass()
		await Promise.all([
			client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891t-h1', type: 'get' } }),
			client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891t-h2', type: 'get' } })
		])
		const ids = rig.receivedPlain.map((entry) => entry.attrs?.id).filter((id) => typeof id === 'string' && id.startsWith('hb891t-h'))
		assert.deepEqual(ids, ['hb891t-h1', 'hb891t-h2'])
	} finally {
		await client.end()
	}
})


// ---- HB-609 addendum 26 --------------------------------------------------------
// A never-committed message's record was keyed by ONE canonical sender
// form. When the LID<->PN link is learned between the first delivery
// (parse failure — never committed, no receipt) and the server
// redelivery, the redelivery canonicalises differently, the lookup
// misses, and its decrypt failure (consumed ratchet key) counts toward
// escalation — resetting a healthy 1:1 session over an unreadable
// message. Pattern A/B/C from the run-2070 probe.

const ADD26_LID = '628222@lid'
const ADD26_PN = '628222@s.whatsapp.net'
const ADD26_ID = 'X-1'

const add26Node = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new TextEncoder().encode(id) }]
})

const runAdd26Variant = async ({ linkBeforeRedelivery, redeliveryFrom }) => {
	const { signal, port, events, service } = makeService()
	signal.decryptParseFailIds.add(ADD26_ID)
	port.inject(add26Node(ADD26_LID, ADD26_ID))
	await waitFor(() => events.decryptFailure.length === 1, 'first parse failure recorded')
	if (linkBeforeRedelivery) {
		port.identity.link(ADD26_PN, ADD26_LID)
	}

	for (let i = 0; i < 3; i++) {
		port.inject(add26Node(redeliveryFrom, ADD26_ID))
	}

	await waitFor(() => events.decryptFailure.length === 4, 'three redeliveries answered')
	await settle(150)
	const out = {
		upserts: events.upserts.length,
		decryptFailures: events.decryptFailure.length,
		escalations: events.escalation.length,
		resets: [...signal.resetPeerIds],
		retryReceipts: port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry').length
	}
	service.dispose()
	return out
}

test('HB-609 add. 26: link learned, redelivery under LID — no escalation, no reset', async () => {
	const out = await runAdd26Variant({ linkBeforeRedelivery: true, redeliveryFrom: ADD26_LID })
	assert.equal(out.upserts, 0, 'the unreadable message is never committed')
	assert.equal(out.decryptFailures, 4, 'first failure + three redeliveries are all surfaced')
	assert.equal(out.escalations, 0, 'no escalation over a known-uncommitted id')
	assert.deepEqual(out.resets, [], 'the healthy session is not reset')
	assert.equal(out.retryReceipts, 0, 'no retry receipt is drawn')
})

test('HB-609 add. 26 control: no link — redelivery recognised as the same uncommitted id', async () => {
	const out = await runAdd26Variant({ linkBeforeRedelivery: false, redeliveryFrom: ADD26_LID })
	assert.equal(out.upserts, 0)
	assert.equal(out.decryptFailures, 4)
	assert.equal(out.escalations, 0)
	assert.deepEqual(out.resets, [])
	assert.equal(out.retryReceipts, 0)
})

test('HB-609 add. 26: link learned, redelivery under PN — no escalation, no reset', async () => {
	const out = await runAdd26Variant({ linkBeforeRedelivery: true, redeliveryFrom: ADD26_PN })
	assert.equal(out.upserts, 0, 'the unreadable message is never committed')
	assert.equal(out.decryptFailures, 4, 'first failure + three redeliveries are all surfaced')
	assert.equal(out.escalations, 0, 'no escalation whichever form the redelivery uses')
	assert.deepEqual(out.resets, [], 'the healthy session is not reset')
	assert.equal(out.retryReceipts, 0, 'no retry receipt is drawn')
})

// ---- HB-885 addendum 2 --------------------------------------------------------
// The addendum 1 fix capped each per-peer retry chain at 500 with an
// observable drop — but the shared overflow chain (address-less
// receipts, or receipts from the 1001st peer while the chain map is
// full) was left uncapped: it grew without bound and without a
// signal. Pattern T2/T3 from the run-2071 probe (T1, the per-peer
// control, is already the HB-885 add. 1 overflow test above).

test('HB-885 add. 2: address-less receipts cap the shared overflow chain at 500, observably', async () => {
	const { events, port, service } = makeService()
	for (let i = 1; i <= 600; i++) {
		port.inject({ tag: 'receipt', attrs: { id: `NA-${i}`, type: 'retry' } })
	}

	// Synchronous read: the overflow chain is capped at 500, the
	// remaining 100 were dropped on the overflow event.
	assert.equal(service.overflowRetryChain.pending, 500, 'the overflow chain never grows past the cap')
	assert.equal(events.retryOverflow.length, 100, 'receipts past the cap were dropped observably')
	assert.equal(events.retryOverflow[0].code, 'messages/retry-receipt-queue-full')
	await waitFor(() => service.overflowRetryChain.pending === 0, 'the overflow chain drains')
	// An address-less receipt has no peer to answer, so the handler
	// returns without an event — the drain itself (pending 0, no
	// further drops) is the proof the capped 500 were processed
	// and the dropped 100 never ran.
	assert.equal(events.retryOverflow.length, 100, 'no further drops happened during the drain')
	service.dispose()
})

test('HB-885 add. 2: receipts past 1000 chains cap the overflow chain, per-peer chains drain fully', async () => {
	const { events, port, service } = makeService()
	const peerJid = (n) => `6289${String(n).padStart(4, '0')}@s.whatsapp.net`
	for (let i = 0; i < 1000; i++) {
		port.inject({ tag: 'receipt', attrs: { from: peerJid(i), id: `P-${i}`, type: 'retry' } })
	}

	assert.equal(service.retryReceiptChains.size, 1000, 'the chain map is full at its budget')
	for (let i = 0; i < 600; i++) {
		port.inject({ tag: 'receipt', attrs: { from: peerJid(1000 + i), id: `Q-${i}`, type: 'retry' } })
	}

	assert.equal(service.overflowRetryChain.pending, 500, 'the overflow chain never grows past the cap')
	assert.equal(events.retryOverflow.length, 100, 'receipts past the cap were dropped observably')
	assert.equal(service.retryReceiptChains.size, 1000, 'no new per-peer chain was created past the budget')
	await waitFor(() => events.retryNotFound.length === 1500, 'every queued receipt was answered not-in-store')
	await settle(100)
	assert.equal(events.retryNotFound.length, 1500, 'the dropped 100 never ran')
	assert.equal(service.retryReceiptChains.size, 0, 'drained per-peer chains are released')
	service.dispose()
})
