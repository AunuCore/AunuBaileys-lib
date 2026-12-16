// Fix-post regression tests for the messages pipeline batch:
// HB-580 (msmsg path must honour dedup/commit/receipt), HB-603 (send
// retry budget follows spec Bagian 7: 5 attempts, 1s x2 backoff capped
// at 30s), HB-605 (dead-letter eviction is observable), HB-562 facet
// run-1485 (a lock-timeout must not orphan an in-flight send or break
// per-chat serialisation), MS-001/HB-533 facet (a retry receipt naming
// an INBOUND message must not reflect it back as our own), MS-002/
// HB-549 facet (dedup keys reconciled across PN/LID address forms),
// MS-004/HB-555 facet (group retry cap is per group+requester, with or
// without a receipt id). Offline rig in the fixall301-messages style.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { TransportError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

const ME_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_LID = '9988776655@lid'
const GROUP = '120363091111111111@g.us'
const BOT_SECRET = new Uint8Array(32).fill(7)
const botKeyBytes = new Uint8Array(32).fill(7)
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 300; i++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

class StubSignal {
	constructor() {
		this.plaintext = buildMessageProto({ text: 'halo masuk' })
		this.encryptGate = undefined
		this.gateFirstOnly = false
		this.encryptCalls = 0
		this.activeEncrypts = 0
		this.maxActiveEncrypts = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		this.encryptCalls += 1
		this.activeEncrypts += 1
		this.maxActiveEncrypts = Math.max(this.maxActiveEncrypts, this.activeEncrypts)
		try {
			if (this.encryptGate !== undefined && (!this.gateFirstOnly || this.encryptCalls === 1)) {
				await this.encryptGate
			}

			return { kind: 'msg', body: protoBytes }
		} finally {
			this.activeEncrypts -= 1
		}
	}

	async processPeerBundle() {}

	async decryptFromGroup() {
		return this.plaintext
	}

	async decryptFromPeer(_peerId, _kind, body) {
		return body
	}

	async processGroupDistribution() {}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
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

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.useTracked = false
		this.trackedMode = 'resolve' // 'resolve' | 'reject'
		this.trackedCalls = 0
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		if (!this.useTracked) {
			this.sendNode(node)
			return
		}

		this.trackedCalls += 1
		if (this.trackedMode === 'reject') {
			throw new TransportError('send-failed', 'scripted tracked send failure')
		}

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

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const events = {
		upserts: [],
		metaAi: [],
		decryptFailures: [],
		retryNotFound: [],
		deadLetters: [],
		deadLetterEvicted: [],
		lockWatchdog: []
	}
	bus.on('messages.upsert', (e) => events.upserts.push(e))
	bus.on('messages.meta-ai', (e) => events.metaAi.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	bus.on('messages.dead-letter', (e) => events.deadLetters.push(e))
	bus.on('messages.dead-letter-evicted', (e) => events.deadLetterEvicted.push(e))
	bus.on('messages.lock-watchdog', (e) => events.lockWatchdog.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, events, service }
}

const incomingText = (from, id, proto = buildMessageProto({ text: 'halo masuk' })) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: proto }]
})

// ---- HB-580 -----------------------------------------------------------------

test('HB-580: a combined msmsg+enc stanza announces the bot payload once, even on redelivery', async () => {
	const { port, events, service } = makeService({ botMessageSecret: () => botKeyBytes })
	const botProto = buildMessageProto({ text: 'bot says hi' })
	const combined = (id) => ({
		tag: 'message',
		attrs: { from: B_JID, id, type: 'text' },
		content: [
			{
				tag: 'msmsg',
				attrs: {},
				content: encryptMsmsgBotMessage({ plaintext: botProto, secret: botKeyBytes, iv: new Uint8Array(12).fill(3), messageId: id, targetJid: ME_JID })
			},
			{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: buildMessageProto({ text: 'regular text' }) }
		]
	})
	port.inject(combined('BOT-1'))
	await waitFor(() => events.upserts.length === 1 && events.metaAi.length === 1, 'first combined delivery')
	port.inject(combined('BOT-1'))
	await settle()
	assert.equal(events.upserts.length, 1, 'the main message stays deduped')
	assert.equal(events.metaAi.length, 1, 'the bot payload must not be announced twice on redelivery')
	service.dispose()
})

test('HB-580: a bot-only stanza is deduped and receipted, so redelivery does not re-announce it', async () => {
	const { port, events, service } = makeService({ botMessageSecret: () => botKeyBytes })
	const botProto = buildMessageProto({ text: 'bot says hi' })
	const botOnly = (id) => ({
		tag: 'message',
		attrs: { from: B_JID, id, type: 'text' },
		content: [
			{
				tag: 'msmsg',
				attrs: {},
				content: encryptMsmsgBotMessage({ plaintext: botProto, secret: botKeyBytes, iv: new Uint8Array(12).fill(3), messageId: id, targetJid: ME_JID })
			}
		]
	})
	port.inject(botOnly('BOT-2'))
	await waitFor(() => events.metaAi.length === 1, 'bot-only first delivery')
	assert.equal(port.receipts().length, 1, 'a bot-only stanza is receipted after its commit point')
	port.inject(botOnly('BOT-2'))
	await settle()
	assert.equal(events.metaAi.length, 1, 'redelivery of a bot-only stanza must not re-announce the payload')
	assert.equal(port.receipts().length, 1, 'the receipt already left: no duplicate receipt either')
	service.dispose()
})

test('HB-580: a bot-only stanza whose payload fails to decrypt still gets no receipt (pinned zero-receipt rule)', async () => {
	const { port, events, service } = makeService({ botMessageSecret: () => new Uint8Array(32).fill(9) })
	const botProto = buildMessageProto({ text: 'bot says hi' })
	port.inject({
		tag: 'message',
		attrs: { from: B_JID, id: 'BOT-3', type: 'text' },
		content: [
			{
				tag: 'msmsg',
				attrs: {},
				content: encryptMsmsgBotMessage({ plaintext: botProto, secret: botKeyBytes, iv: new Uint8Array(12).fill(3), messageId: 'BOT-3', targetJid: ME_JID })
			}
		]
	})
	await waitFor(() => events.decryptFailures.length === 1, 'bot decrypt failure surfaced')
	assert.equal(events.metaAi.length, 0)
	assert.equal(port.receipts().length, 0, 'no receipt of any kind for an uncommitted message')
	service.dispose()
})

// ---- HB-603 -----------------------------------------------------------------

test('HB-603: the send retry budget is the spec budget — 5 attempts, backoff 1s x2 capped at 30s', async () => {
	const sleeps = []
	const { port, events, service } = makeService({
		sleep: async (ms) => {
			sleeps.push(ms)
		}
	})
	port.useTracked = true
	port.trackedMode = 'reject'
	await assert.rejects(
		service.send(B_JID, { text: 'never flushed' }, { messageId: 'SPEC-1' }),
		(err) => err.code === 'transport/send-failed'
	)
	assert.equal(port.trackedCalls, 5, 'spec Bagian 7: five attempts before the budget is exhausted')
	assert.deepEqual(sleeps, [1000, 2000, 4000, 8000], 'exponential backoff starting at 1s, factor 2 (cap 30s not yet reached)')
	assert.equal(events.deadLetters.length, 1)
	assert.equal(events.deadLetters[0].entry.attempts, 5)
	service.dispose()
})

// ---- HB-605 -----------------------------------------------------------------

test('HB-605: evicting the oldest dead-letter past the cap is observable, not silent', async () => {
	const { port, events, service } = makeService()
	port.useTracked = true
	port.trackedMode = 'reject'
	for (let i = 0; i < 501; i++) {
		await assert.rejects(service.send(B_JID, { text: `doomed ${i}` }, { messageId: `DL-${i}` }))
	}

	assert.equal(service.deadLetters().length, 500, 'the dead-letter list stays within its cap')
	assert.ok(events.deadLetterEvicted.length >= 1, 'the eviction of the oldest entry must be observable')
	assert.equal(events.deadLetterEvicted[0].entry.chatId, B_JID)
	assert.equal(events.deadLetterEvicted[0].entry.errorCode, 'transport/send-failed')
	assert.equal(service.deadLetters()[0].errorCode, 'transport/send-failed')
	service.dispose()
})

// ---- HB-562 facet (run-1485) --------------------------------------------------

test('HB-562 facet: after a lock-timeout the next send to the same chat waits for the timed-out send to settle', async () => {
	// Loaded-host budget: the verdict under test is the
	// serialisation, not the wall time the lock handoff
	// lands in — the second send's wait must stay far
	// inside its own lock budget even when the host is
	// contended.
	const { signal, port, events, service } = makeService({ lockTimeoutMs: 500 })
	let openGate
	signal.encryptGate = new Promise((resolve) => {
		openGate = resolve
	})
	signal.gateFirstOnly = true
	const first = service.send(B_JID, { text: 'macet' }, { messageId: 'ORPHAN-1' })
	await assert.rejects(first, (err) => err.code === 'messages/lock-timeout')
	assert.ok(events.lockWatchdog.length >= 1, 'the watchdog event fires')

	const second = service.send(B_JID, { text: 'berikutnya' }, { messageId: 'NEXT-1' })
	await settle(40)
	assert.equal(signal.encryptCalls, 1, 'serialisation: the second send must not start while the timed-out send is still in flight')
	openGate()
	const secondStored = await second
	assert.equal(secondStored.id, 'NEXT-1')
	assert.equal(signal.maxActiveEncrypts, 1, 'per-chat serialisation was never broken')
	assert.ok(service.messageStore.get(B_JID, 'ORPHAN-1'), 'the timed-out send settles and commits observably instead of vanishing')
	assert.ok(service.messageStore.get(B_JID, 'NEXT-1'))
	assert.equal(port.messagesTo(B_JID).length, 2)
	service.dispose()
})

// ---- MS-001 / HB-533 facet ----------------------------------------------------

test('MS-001: a retry receipt naming an INBOUND message is answered not-in-store and reflects nothing back', async () => {
	const { port, events, service } = makeService()
	port.inject(incomingText(B_JID, 'INB-1', buildMessageProto({ text: 'peer secret words' })))
	await waitFor(() => events.upserts.length === 1, 'inbound committed')
	assert.equal(service.messageStore.get(B_JID, 'INB-1')?.fromMe, false, 'control: the stored record is inbound')

	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'INB-1', type: 'retry' } })
	await waitFor(() => events.retryNotFound.length === 1, 'not-in-store answer for the inbound id')
	assert.equal(events.retryNotFound[0].reason, 'not-in-store')
	await settle()
	assert.equal(port.messagesTo(B_JID).length, 0, 'the peer content must not be re-sent as our own outbound message')
	service.dispose()
})

test('MS-001 control: a retry receipt naming our own OUTBOUND message still re-sends it', async () => {
	const { port, service } = makeService()
	const sent = await service.send(B_JID, { text: 'simpan aku' })
	const before = port.messagesTo(B_JID).length
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: sent.id, type: 'retry' } })
	await waitFor(() => port.messagesTo(B_JID).length === before + 1, 'outbound re-send delivered')
	service.dispose()
})

// ---- MS-002 / HB-549 facet ----------------------------------------------------

test('MS-002: a redelivery under the other address form, after the PN/LID link is learned, is deduped', async () => {
	const { port, events, service } = makeService()
	const proto = buildMessageProto({ text: 'same message' })
	port.inject(incomingText(B_JID, 'MSG-C', proto))
	await waitFor(() => events.upserts.length === 1, 'control first commit')
	port.inject(incomingText(B_JID, 'MSG-C', proto))
	await settle()
	assert.equal(events.upserts.length, 1, 'control: same-form redelivery is deduped')

	port.inject(incomingText(B_LID, 'MSG-X', proto))
	await waitFor(() => events.upserts.length === 2, 'LID first commit')
	port.identity.link(B_JID, B_LID)
	port.inject(incomingText(B_JID, 'MSG-X', proto))
	await settle()
	assert.equal(events.upserts.length, 2, 'cross-form redelivery of the same message must be deduped once the link is known')
	service.dispose()
})

// ---- MS-004 / HB-555 facet ----------------------------------------------------

const seedGroup = async ({ port, service }) => {
	await service.send(GROUP, { text: 'hello group' }, { groupMembers: [B_JID] })
	assert.equal(port.messagesTo(B_JID).length, 1, 'setup: one distribution send to the member')
}

test('MS-004: rotating the receipt id does not reset the group retry cap (cap is per group+requester)', async () => {
	const rig = makeService()
	const { port, events, service } = rig
	await seedGroup(rig)
	for (let i = 0; i < 7; i++) {
		port.inject({ tag: 'receipt', attrs: { to: GROUP, participant: B_JID, id: `ROT-${i}`, type: 'retry' } })
	}

	await waitFor(() => events.retryNotFound.some((e) => e.reason === 'retry-limit'), 'retry-limit after the cap')
	await settle()
	assert.equal(port.messagesTo(B_JID).length, 1 + 5, 'exactly five distribution re-sends, whatever ids the receipts carry')
	service.dispose()
})

test('MS-004: a group retry receipt WITHOUT an id is capped too', async () => {
	const rig = makeService()
	const { port, events, service } = rig
	await seedGroup(rig)
	for (let i = 0; i < 7; i++) {
		port.inject({ tag: 'receipt', attrs: { to: GROUP, participant: B_JID, type: 'retry' } })
	}

	await waitFor(() => events.retryNotFound.some((e) => e.reason === 'retry-limit'), 'retry-limit for the id-less form')
	await settle()
	assert.equal(port.messagesTo(B_JID).length, 1 + 5, 'the id-less form is capped exactly like the id form')
	service.dispose()
})
