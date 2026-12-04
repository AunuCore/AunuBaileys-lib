// Follow-up regression tests for MessagesService:
// - HB-526: a tracked send must resolve before the outbound commit;
//   a rejected tracked send commits nothing and lands in dead-letter.
// - HB-533: 1:1 retry receipts are answered from the store (same id,
//   fresh encryption), unknown ids and over-cap requests get a
//   structured 'messages.retry-not-found' event; the group branch
//   (distribution re-send) is unchanged.
// - HB-534: readMessages follows the 'readreceipts' privacy setting,
//   learned from 'settings.update' on the shared bus (PrivacyService)
//   or from the initial cache option; unknown setting means 'read'.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}

	messagesTo(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}
}

/** FakePort with a scriptable tracked send (HB-526 port contract). */
class TrackedFakePort extends FakePort {
	constructor(signal, meJid) {
		super(signal, meJid)
		this.trackedMode = 'resolve'
		this.trackedCalls = []
		this.pendingTracked = []
	}

	async sendNodeTracked(node) {
		this.trackedCalls.push(node)
		if (this.trackedMode === 'reject') {
			throw new TransportError('send-failed', 'scripted tracked send failure')
		}

		if (this.trackedMode === 'manual') {
			await new Promise((resolve) => {
				this.pendingTracked.push(resolve)
			})
		}

		this.sent.push(node)
	}

	resolveTracked() {
		for (const resolve of this.pendingTracked.splice(0)) {
			resolve()
		}
	}
}

/** Stub port for PrivacyService: every iq query succeeds with a bare result. */
class IqStubPort {
	constructor() {
		this.queries = []
	}

	sendNode() {}

	async query(node) {
		this.queries.push(node)
		return { tag: 'iq', attrs: { type: 'result', id: node.attrs?.id ?? 'q1' }, content: [] }
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: B_JID } }
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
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

const pairedProviders = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	return { a, b }
}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

/** Wrap a stanza sent by A as the incoming stanza B's port would receive. */
const stampFrom = (node) => {
	const attrs = { ...node.attrs }
	if (node.attrs.to === GROUP) {
		attrs.from = GROUP
		attrs.participant = A_JID
	} else {
		attrs.from = A_JID
	}

	return { ...node, attrs }
}

/** Encrypt a proto with provider A for peer B and wrap it as an incoming stanza for B's port. */
const incomingNodeFor = async (providerA, protoBytes, id) => {
	const encrypted = await providerA.encryptForPeer(B_ID, protoBytes)
	return {
		tag: 'message',
		attrs: { from: A_JID, id, type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
	}
}

// ---- HB-526 ---------------------------------------------------------------

test('HB-526: the outbound commit waits for the tracked send to resolve', async () => {
	const { a } = await pairedProviders()
	const port = new TrackedFakePort(a, A_JID)
	port.trackedMode = 'manual'
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()

	const sendPromise = service.send(B_JID, { text: 'tracked hello' }, { messageId: 'TRK-PENDING' })
	await waitFor(() => port.trackedCalls.length === 1, 'tracked send invoked')
	assert.equal(
		service.messageStore.get(B_JID, 'TRK-PENDING'),
		undefined,
		'message must not be committed while the tracked send is still pending'
	)

	port.resolveTracked()
	const stored = await sendPromise
	assert.equal(stored.id, 'TRK-PENDING')
	assert.ok(service.messageStore.get(B_JID, 'TRK-PENDING'), 'message committed after the tracked send resolved')
	service.dispose()
})

test('HB-526: a rejected tracked send commits nothing and lands in dead-letter after the attempts run out', async () => {
	const { a } = await pairedProviders()
	const port = new TrackedFakePort(a, A_JID)
	port.trackedMode = 'reject'
	const bus = new TypedBus()
	const deadLetters = []
	bus.on('messages.dead-letter', ({ entry }) => deadLetters.push(entry))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()

	await assert.rejects(
		service.send(B_JID, { text: 'never flushed' }, { messageId: 'TRK-REJECT' }),
		(err) => err instanceof TransportError && err.code === 'transport/send-failed'
	)
	assert.equal(port.trackedCalls.length, 5, 'the tracked send is retried within the bounded send budget (spec Bagian 7: 5 attempts, HB-603)')
	assert.equal(service.messageStore.get(B_JID, 'TRK-REJECT'), undefined, 'a failed send is never committed')
	assert.equal(deadLetters.length, 1, 'exactly one dead-letter event')
	assert.equal(deadLetters[0].errorCode, 'transport/send-failed')
	assert.equal(service.deadLetters().length, 1)
	service.dispose()
})

test('HB-526: a port without a tracked send keeps the synchronous commit behaviour', async () => {
	const { a } = await pairedProviders()
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()

	const stored = await service.send(B_JID, { text: 'plain handoff' }, { messageId: 'TRK-FALLBACK' })
	assert.equal(stored.id, 'TRK-FALLBACK')
	assert.ok(service.messageStore.get(B_JID, 'TRK-FALLBACK'))
	assert.equal(port.messagesTo(B_JID).length, 1)
	service.dispose()
})

// ---- HB-533 ---------------------------------------------------------------

const makePair = async () => {
	const { a, b } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const busA = new TypedBus()
	const serviceA = new MessagesService(portA, busA, { sleep: instantSleep })
	serviceA.start()
	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const upsertsB = []
	busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()
	return { portA, busA, serviceA, portB, serviceB, upsertsB }
}

test('HB-533: a 1:1 retry receipt re-sends the stored message under the same id (bare and routed forms)', async () => {
	const { portA, serviceA, portB, upsertsB, serviceB } = await makePair()

	const sent = await serviceA.send(B_JID, { text: 'halo B, baca ini' })
	const stanza = portA.messagesTo(B_JID).at(-1)
	assert.ok(stanza)
	portB.inject(stampFrom(stanza))
	await waitFor(() => upsertsB.length === 1, 'B commits the original message')

	const before = portA.messagesTo(B_JID).length
	portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: sent.id, type: 'retry' } })
	await waitFor(() => portA.messagesTo(B_JID).length === before + 1, 'bare-form retry receipt is answered')
	assert.equal(portA.messagesTo(B_JID).at(-1)?.attrs.id, sent.id, 'the re-send keeps the original message id')

	portA.inject({ tag: 'receipt', attrs: { from: B_JID, to: A_JID, id: sent.id, type: 'retry' } })
	await waitFor(() => portA.messagesTo(B_JID).length === before + 2, 'routed-form retry receipt is answered')
	assert.equal(portA.messagesTo(B_JID).at(-1)?.attrs.id, sent.id)

	serviceA.dispose()
	serviceB.dispose()
})

test('HB-533: a retry receipt for an unknown id answers retry-not-found and sends nothing', async () => {
	const { portA, busA, serviceA, serviceB } = await makePair()
	const notFound = []
	busA.on('messages.retry-not-found', (payload) => notFound.push(payload))

	const unknownId = 'FFFFFFFF000000000000000000000000'
	const before = portA.messages().length
	portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: unknownId, type: 'retry' } })
	await waitFor(() => notFound.length === 1, 'retry-not-found emitted')
	assert.deepEqual(notFound[0], { chatId: B_JID, messageId: unknownId, reason: 'not-in-store' })
	await sleep(25)
	assert.equal(portA.messages().length, before, 'no stanza is sent for an unknown id')

	serviceA.dispose()
	serviceB.dispose()
})

test('HB-533: re-sends per message are capped at 5, then retry-limit is answered', async () => {
	const { portA, busA, serviceA, serviceB } = await makePair()
	const notFound = []
	busA.on('messages.retry-not-found', (payload) => notFound.push(payload))

	const sent = await serviceA.send(B_JID, { text: 'cap me' })
	const base = portA.messagesTo(B_JID).length
	for (let i = 1; i <= 5; i++) {
		portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: sent.id, type: 'retry' } })
		await waitFor(() => portA.messagesTo(B_JID).length === base + i, `re-send ${i}`)
	}

	portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: sent.id, type: 'retry' } })
	await waitFor(() => notFound.length === 1, 'retry-limit emitted')
	assert.deepEqual(notFound[0], { chatId: B_JID, messageId: sent.id, reason: 'retry-limit' })
	await sleep(25)
	assert.equal(portA.messagesTo(B_JID).length, base + 5, 'no sixth re-send leaves')

	serviceA.dispose()
	serviceB.dispose()
})

test('HB-533: the group branch still re-sends the sender-key distribution', async () => {
	const { portA, serviceA, serviceB } = await makePair()

	const gsent = await serviceA.send(GROUP, { text: 'grup kontrol' }, { groupMembers: [B_JID] })
	assert.equal(portA.messagesTo(B_JID).length, 1, 'one distribution stanza from the group send')
	portA.inject({ tag: 'receipt', attrs: { from: B_JID, to: GROUP, id: gsent.id, type: 'retry', participant: B_JID } })
	await waitFor(() => portA.messagesTo(B_JID).length === 2, 'group retry receipt re-sends the distribution')

	serviceA.dispose()
	serviceB.dispose()
})

// ---- HB-534 ---------------------------------------------------------------

test('HB-534: readMessages follows the readreceipts setting shared over the bus', async () => {
	const { a, b } = await pairedProviders()
	const portB = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(portB, bus, { sleep: instantSleep })
	service.start()
	const privacy = new PrivacyService(new IqStubPort(), bus)

	const readTypeFor = (id) => portB.receipts().find((node) => node.attrs.id === id && typeof node.attrs.type === 'string')?.attrs.type
	const deliver = async (id, text) => {
		portB.inject(await incomingNodeFor(a, buildOutgoing({ text }).protoBytes, id))
		await waitFor(() => upserts.some((message) => message.id === id), `upsert ${id}`)
	}

	await deliver('IN-READ-1', 'satu')
	assert.equal(service.readMessages(A_JID, ['IN-READ-1']), 1)
	assert.equal(readTypeFor('IN-READ-1'), 'read', 'default before the setting is known')

	await privacy.setReadReceiptsPrivacy('none')
	await deliver('IN-READ-2', 'dua')
	assert.equal(service.readMessages(A_JID, ['IN-READ-2']), 1)
	assert.equal(readTypeFor('IN-READ-2'), 'read-self', 'readreceipts=none must not leak a read receipt')

	await privacy.setReadReceiptsPrivacy('all')
	await deliver('IN-READ-3', 'tiga')
	assert.equal(service.readMessages(A_JID, ['IN-READ-3']), 1)
	assert.equal(readTypeFor('IN-READ-3'), 'read', 'readreceipts=all restores plain read receipts')

	await deliver('IN-READ-4', 'empat')
	service.dispose()
	await privacy.setReadReceiptsPrivacy('none')
	// HB-698 addendum 10 supersedes the old post-dispose behaviour
	// this test used to pin: a disposed service sends nothing, so
	// readMessages now refuses with 'messages/disposed' and no
	// receipt frame leaves for IN-READ-4 (the settings update after
	// dispose is likewise inert — the service is gone).
	assert.throws(
		() => service.readMessages(A_JID, ['IN-READ-4']),
		(err) => err instanceof KernelError && err.code === 'messages/disposed'
	)
	assert.equal(readTypeFor('IN-READ-4'), undefined, 'no receipt was sent after dispose')
})

test('HB-534: the initial cache option applies before any settings event', async () => {
	const { a, b } = await pairedProviders()
	const portB = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(portB, bus, { sleep: instantSleep, readReceiptsPrivacy: 'none' })
	service.start()

	portB.inject(await incomingNodeFor(a, buildOutgoing({ text: 'cache awal' }).protoBytes, 'IN-CACHE'))
	await waitFor(() => upserts.length === 1, 'upsert')
	assert.equal(service.readMessages(A_JID, ['IN-CACHE']), 1)
	const receipt = portB.receipts().find((node) => node.attrs.id === 'IN-CACHE' && typeof node.attrs.type === 'string')
	assert.equal(receipt?.attrs.type, 'read-self')
	service.dispose()
})
