// fix325-coord14-messages-recv.test.mjs — batch 3.0.25 COORD14
// items 390 (HB-609 add. 101), 392 (HB-698 add. 44),
// 393 (HB-561 add. 1), 394 (HB-676 add. 142).
//
// 390: the strike path emitted decrypt-failure-escalation on
// EVERY failure at/past the threshold while the MAC/group
// siblings emit only at multiples.
// 392: readMessages emitted receipt-failed/read-store-failed
// from async settles landing after dispose().
// 393: the early dedup branches re-sent a confirmed delivery
// receipt on every redelivery (receipted mark ignored).
// 394: a synchronously throwing backoff sleep escaped send()
// raw because this.sleep(ms) was evaluated before the try.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const instantSleep = async () => {}
const settle = () => sleep(60)

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 600; i++) {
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
		throw new Error('query not used')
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

	receiptsFor(id) {
		return this.sent.filter((n) => n.tag === 'receipt' && n.attrs?.id === id && n.attrs?.type === undefined)
	}

	messagesWithId(id) {
		return this.sent.filter((n) => n.tag === 'message' && n.attrs?.id === id)
	}
}

// ---- real-engine rig (items 390, 393) ---------------------------------------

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

const makeEngineRig = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	const bundleFault = { armed: false }
	const origBundle = a.ownPreKeyBundle.bind(a)
	a.ownPreKeyBundle = async (...args) => {
		if (bundleFault.armed) {
			throw new Error('bundle unavailable')
		}

		return origBundle(...args)
	}

	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [], resetFailed: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.session-reset-failed', (e) => events.resetFailed.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { a, b, port, bus, events, service, bundleFault }
}

const stanzaFromB = async (b, text, id, corrupt = false) => {
	const encrypted = await b.encryptForPeer(A_ID, buildOutgoing({ text }).protoBytes)
	let body = encrypted.body
	if (corrupt) {
		body = new Uint8Array(body)
		body[Math.floor(body.length / 2)] ^= 0xff
	}

	return {
		tag: 'message',
		attrs: { from: B_JID, id, type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: body }],
		_kind: encrypted.kind
	}
}

const encOf = (stanza) => {
	const enc = (Array.isArray(stanza.content) ? stanza.content : []).find((c) => c.tag === 'enc')
	return { type: enc.attrs?.type, body: enc.content }
}

const steadyState = async (rig) => {
	const { b, port, events, service } = rig
	port.inject(await stanzaFromB(b, 'halo masuk', 'OK-1'))
	await waitFor(() => events.upserts.length === 1, 'handshake first upsert')
	await service.send(B_JID, { text: 'balasan' }, { messageId: 'M0' })
	const enc0 = encOf(port.messagesWithId('M0')[0])
	await b.decryptFromPeer(A_ID, enc0.type, enc0.body)
}

// ---- item 390 / HB-609 addendum 101 ------------------------------------------

test('item 390: strike escalation fires at threshold multiples only, not on every failure past the threshold', async () => {
	const rig = await makeEngineRig()
	const { b, port, events, service } = rig
	await steadyState(rig)
	// The recovery bundle cannot be built, so recovery aborts
	// at each multiple and the failure run keeps counting —
	// the exact consecutive-failure run that flooded the host.
	rig.bundleFault.armed = true
	port.inject(await stanzaFromB(b, 'pembuka rantai', 'OK-2'))
	await waitFor(() => events.upserts.some((m) => m.id === 'OK-2'), 'genuine first message commits')
	for (const id of ['FAIL-1', 'FAIL-2', 'FAIL-3', 'FAIL-4', 'FAIL-5']) {
		port.inject(await stanzaFromB(b, `pesan ${id}`, id, true))
	}

	await waitFor(() => events.decryptFailures.length === 5, 'five failures counted')
	await settle()
	assert.equal(events.escalations.length, 1, 'exactly one escalation across failures 3-5 (the threshold multiple), not one per failure')
	assert.equal(events.escalations[0].failures, 3)

	port.inject(await stanzaFromB(b, 'pesan FAIL-6', 'FAIL-6', true))
	await waitFor(() => events.escalations.length === 2, 'second escalation at the next multiple')
	assert.equal(events.escalations[1].failures, 6)
	service.dispose()
})

// ---- item 393 / HB-561 addendum 1 --------------------------------------------

test('item 393: a confirmed delivery receipt is not re-sent on redelivery', async () => {
	const rig = await makeEngineRig()
	const { b, port, events, service } = rig
	await steadyState(rig)
	const stanza = await stanzaFromB(b, 'sekali saja', 'DUP-1')
	port.inject(stanza)
	await waitFor(() => events.upserts.some((m) => m.id === 'DUP-1'), 'message commits')
	await settle()
	assert.equal(port.receiptsFor('DUP-1').length, 1, 'the first delivery drew exactly one receipt')

	port.inject(stanza)
	port.inject(stanza)
	await settle()
	assert.equal(port.receiptsFor('DUP-1').length, 1, 'redeliveries of a receipted message draw no duplicate receipt')
	assert.equal(events.upserts.filter((m) => m.id === 'DUP-1').length, 1, 'the message still commits exactly once')
	service.dispose()
})

// ---- stub rig (items 392, 394) ------------------------------------------------

class StubSignal {
	constructor() {
		this.keyId = 100
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
		this.encryptScript = []
		this.encryptCalls = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa, 0x55]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		this.encryptCalls += 1
		if (this.encryptScript.length > 0) {
			const next = this.encryptScript.shift()
			if (next instanceof Error) {
				throw next
			}
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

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

	async resetPeer() {}

	async decryptFromGroup() {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: group decrypt failure')
		}

		return this.plaintext
	}

	async decryptFromPeer() {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub: decrypt failure')
		}

		return this.plaintext
	}

	async processGroupDistribution() {}
}

const makeStubService = (options = {}, portFactory) => {
	const signal = new StubSignal()
	const port = portFactory ? portFactory(signal) : new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const events = { upserts: [], receiptFailed: [], readStoreFailed: [], deadLetter: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.receipt-failed', (e) => events.receiptFailed.push(e))
	bus.on('messages.read-store-failed', (e) => events.readStoreFailed.push(e))
	bus.on('messages.dead-letter', (e) => events.deadLetter.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

const incomingTextNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

// ---- item 392 / HB-698 addendum 44 -------------------------------------------

test('item 392: the async readMessages batch emits nothing after dispose settles its lookup', async () => {
	const store = new MemoryMessageStore()
	let releaseLookup
	const lookupGate = new Promise((resolve) => {
		releaseLookup = resolve
	})
	store.getInbound = () => lookupGate
	const { events, service } = makeStubService({ store })
	const pending = service.readMessages(B_JID, ['IN-1'])
	assert.equal(typeof pending?.then, 'function', 'the async store takes the async batch path')
	service.dispose()
	releaseLookup(undefined)
	await pending
	await settle()
	assert.equal(events.readStoreFailed.length, 0, 'no read-store-failed emit from the disposed service')
})

test('item 392: a read receipt port settle after dispose emits no receipt-failed', async () => {
	let rejectReceipt
	const receiptGate = new Promise((_resolve, reject) => {
		rejectReceipt = reject
	})
	class GatedReceiptPort extends FakePort {
		sendNode(node) {
			if (node.tag === 'receipt' && node.attrs?.type === 'read') {
				return receiptGate
			}

			return super.sendNode(node)
		}
	}

	const { port, events, service } = makeStubService({}, (signal) => new GatedReceiptPort(signal, A_JID))
	port.inject(incomingTextNode(B_JID, 'IN-1'))
	await waitFor(() => events.upserts.some((m) => m.id === 'IN-1'), 'inbound message commits')
	// Batch 3.1.2 amendment (fix1917): the count defers into a
	// Promise<number> until the port ack is judged — the gated
	// handoff no longer counts as sent up front, and its late
	// rejection settles the count at 0, still silently.
	const pending = service.readMessages(B_JID, ['IN-1'])
	assert.ok(pending instanceof Promise, 'an unjudged ack defers the count')
	service.dispose()
	rejectReceipt(new Error('port boom after dispose'))
	assert.equal(await pending, 0, 'the refused ack does not count')
	await settle()
	assert.equal(events.receiptFailed.length, 0, 'the late port rejection settles silently after dispose')
})

test('item 392 control: a live service still reports read receipt failures', async () => {
	class FailingReceiptPort extends FakePort {
		sendNode(node) {
			if (node.tag === 'receipt' && node.attrs?.type === 'read') {
				throw new Error('port boom')
			}

			return super.sendNode(node)
		}
	}

	const { port, events, service } = makeStubService({}, (signal) => new FailingReceiptPort(signal, A_JID))
	port.inject(incomingTextNode(B_JID, 'IN-1'))
	await waitFor(() => events.upserts.some((m) => m.id === 'IN-1'), 'inbound message commits')
	assert.equal(service.readMessages(B_JID, ['IN-1']), 0)
	assert.equal(events.receiptFailed.length, 1, 'the live failure still surfaces on receipt-failed')
	service.dispose()
})

// ---- item 394 / HB-676 addendum 142 ------------------------------------------

test('item 394: a synchronously throwing backoff sleep takes the structured backoff verdict', async () => {
	const syncThrowingSleep = () => {
		throw new Error('sleep boom')
	}
	const { signal, service } = makeStubService({ sleep: syncThrowingSleep })
	signal.encryptScript = [new SignalError('encrypt-failed', 'stub: transient encrypt failure')]
	await assert.rejects(
		service.send(B_JID, { text: 'halo' }),
		(err) => err instanceof KernelError && err.code === 'messages/backoff-failed' && err.message !== 'sleep boom',
		'the sync throw is converted, never raw'
	)
	assert.equal(service.deadLetters().length, 1)
	assert.equal(service.deadLetters()[0].errorCode, 'messages/backoff-failed', 'the dead letter names the backoff failure, not unknown-error')
	service.dispose()
})

test('item 394 control: an async-rejecting sleep keeps the same verdict', async () => {
	const { signal, service } = makeStubService({
		sleep: async () => {
			throw new Error('sleep boom')
		}
	})
	signal.encryptScript = [new SignalError('encrypt-failed', 'stub: transient encrypt failure')]
	await assert.rejects(service.send(B_JID, { text: 'halo' }), (err) => err instanceof KernelError && err.code === 'messages/backoff-failed')
	assert.equal(service.deadLetters()[0].errorCode, 'messages/backoff-failed')
	service.dispose()
})
