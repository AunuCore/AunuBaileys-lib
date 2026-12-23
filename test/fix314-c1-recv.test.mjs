// fix314-c1-recv.test.mjs — Batch C1 regression tests for release
// 3.0.14 (receive pipeline):
// - HB-931 add. 1: bot-only dedup was recorded before the durable
//   marker commit, so a failed commit acked the redelivery and the
//   payload was lost; dedup now follows the marker.
// - HB-609 add. 44: the history-sync branch swallowed decrypted
//   stanzas with no dedup/record, so redeliveries struck the
//   failure counter; the processor verdict is now honoured.
// - HB-630 add. 1: the decrypt-failure counter key used the raw
//   chat form, splitting a linked peer's counter in two.
// - HB-698 add. 15: four receive-path awaits had no post-await
//   disposed re-check; a dead service reset sessions, sent
//   receipts, committed and emitted.
// - HB-931 add. 2: the bot-only branch decrypted before consulting
//   the durable marker, so a secretless redelivery never re-drew
//   its owed receipt.
// - HB-1006: a committed newsletter plaintext post never invoked
//   onContent.
// - HB-627 add. 5: the durable committed-check ignored the sender,
//   swallowing another group participant's same-id message.
// - HB-676 add. 28: async MessageStore / botMessageSecret answers
//   were treated as settled values (receipt before commit, stanza
//   swallowed, fabricated read receipt, unhandled rejection).
// - HB-742 add. 2: the receive-queue byte walk stopped counting
//   past depth 32.
// - HB-1011 add. 1: a malformed peerSessionInfo answer reset a
//   healthy session on non-evidence.
// - HB-1013: stanza username attributes map onto the message key
//   fields of the stored record.
// - HB-811 add. 1: a group retry receipt with participant='' was
//   dropped silently instead of falling back to `from`.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto, buildSenderKeyDistributionProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_LID = '9988776655@lid'
const C_JID = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const CHANNEL = '120363000@newsletter'
const enc = new TextEncoder()
const instantSleep = () => Promise.resolve()
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const gate = () => {
	let release
	const promise = new Promise((resolve) => {
		release = resolve
	})
	return { promise, release }
}

class StubSignal {
	constructor() {
		this.resetPeerIds = []
		this.decryptBehavior = undefined
		this.groupDecryptBehavior = undefined
		this.decryptCalls = 0
		this.groupDecryptCalls = 0
		this.peerSessionInfoBehavior = undefined
		this.ownBundleBehavior = undefined
		this.distributionBehavior = undefined
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async peerSessionInfo(peerId) {
		if (this.peerSessionInfoBehavior !== undefined) {
			return this.peerSessionInfoBehavior(peerId)
		}

		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(_peerId, _kind, body) {
		this.decryptCalls += 1
		if (this.decryptBehavior !== undefined) {
			return this.decryptBehavior(body)
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		if (this.ownBundleBehavior !== undefined) {
			return this.ownBundleBehavior()
		}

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

	async processGroupDistribution(groupId, senderId, distribution) {
		if (this.distributionBehavior !== undefined) {
			return this.distributionBehavior(groupId, senderId, distribution)
		}
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup(_groupId, _senderId, body) {
		this.groupDecryptCalls += 1
		if (this.groupDecryptBehavior !== undefined) {
			return this.groupDecryptBehavior(body)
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
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => { set.delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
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
		this.sent.push(node)
	}
}

const makeService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = {
		decryptFailure: [],
		escalation: [],
		upserts: [],
		commitFailed: [],
		overflow: [],
		metaAi: [],
		retryNotFound: [],
		sessionResetFailed: [],
		readStoreFailed: []
	}
	bus.on('messages.decrypt-failure', (event) => events.decryptFailure.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalation.push(event))
	bus.on('messages.upsert', (event) => events.upserts.push(event.message))
	bus.on('messages.commit-failed', (event) => events.commitFailed.push(event))
	bus.on('messages.receive-queue-overflow', (event) => events.overflow.push(event))
	bus.on('messages.meta-ai', (event) => events.metaAi.push(event))
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.session-reset-failed', (event) => events.sessionResetFailed.push(event))
	bus.on('messages.read-store-failed', (event) => events.readStoreFailed.push(event))
	const store = options.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep, ...options.serviceOptions })
	service.start()
	return { signal, port, bus, events, service, store }
}

const msgNode = (from, id, attrs = {}) => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode(id) }]
})
const groupNode = (participant, id, attrs = {}) => ({
	tag: 'message',
	attrs: { from: GROUP, id, type: 'text', participant, ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: enc.encode(id) }]
})
const receipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === undefined)
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')

const botKeyBytes = new Uint8Array(32).fill(7)
const botOnlyNode = (id) => ({
	tag: 'message',
	attrs: { from: B_JID, id, type: 'text' },
	content: [
		{
			tag: 'msmsg',
			attrs: {},
			content: encryptMsmsgBotMessage({
				plaintext: buildMessageProto({ text: 'bot says hi' }),
				secret: botKeyBytes,
				iv: new Uint8Array(12).fill(3),
				messageId: id,
				targetJid: SELF
			})
		}
	]
})

// ---- HB-931 addendum 1: bot dedup after marker commit --------------------------

test('HB-931 add. 1: a failed bot marker commit does not ack the redelivery — it commits, receipts and announces', async () => {
	class FlakyStore extends MemoryMessageStore {
		constructor() {
			super()
			this.failOnce = true
		}

		upsert(chatId, message) {
			if (this.failOnce) {
				this.failOnce = false
				throw new Error('stub store commit failure')
			}

			super.upsert(chatId, message)
		}
	}

	const { port, events, service, store } = makeService({
		store: new FlakyStore(),
		serviceOptions: { botMessageSecret: () => botKeyBytes }
	})
	port.inject(botOnlyNode('BOT-FAIL'))
	await waitFor(() => events.commitFailed.length === 1, 'marker commit failure surfaced')
	assert.equal(events.metaAi.length, 0)
	assert.equal(receipts(port).length, 0)
	port.inject(botOnlyNode('BOT-FAIL'))
	await waitFor(() => events.metaAi.length === 1, 'redelivery announced after the store recovered')
	assert.equal(receipts(port).length, 1)
	assert.equal(store.getInbound(B_JID, 'BOT-FAIL')?.botMsmsg, true)
	service.dispose()
})

// ---- HB-931 addendum 2: marker before decrypt ----------------------------------

test('HB-931 add. 2: a committed bot stanza redelivered without the secret still re-draws its owed receipt', async () => {
	const store = new MemoryMessageStore()
	store.upsert(B_JID, {
		id: 'BOT-DONE',
		chatId: B_JID,
		from: B_JID,
		fromMe: false,
		content: { text: 'bot says hi' },
		timestamp: 1,
		botMsmsg: true
	})
	// No botMessageSecret at all: the post-restart secretless case.
	const { port, events, service } = makeService({ store })
	port.inject(botOnlyNode('BOT-DONE'))
	await waitFor(() => receipts(port).length === 1, 'owed receipt re-sent from the marker')
	await settle()
	assert.equal(events.metaAi.length, 0, 'no re-announce')
	assert.equal(events.decryptFailure.length, 0, 'no false no-enc-node failure')
	service.dispose()

	// Rotated-secret variant: decryption would fail, the marker wins.
	const rotated = makeService({ store, serviceOptions: { botMessageSecret: () => new Uint8Array(32).fill(9) } })
	rotated.port.inject(botOnlyNode('BOT-DONE'))
	await waitFor(() => receipts(rotated.port).length === 1, 'owed receipt re-sent despite the rotated secret')
	await settle()
	assert.equal(rotated.events.decryptFailure.length, 0)
	rotated.service.dispose()
})

// ---- HB-609 addendum 44: history-sync verdict ----------------------------------

const historyProto = () => {
	const notification = new ProtoWriter().varintField(6, 3).varintField(7, 1).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

test('HB-609 add. 44: a refused history-sync notification records the id — redeliveries never strike or reset', async () => {
	let processorCalls = 0
	const { signal, port, events, service } = makeService({
		serviceOptions: {
			historySyncProcessor: {
				handleNotification: async () => {
					processorCalls += 1
					return false
				}
			}
		}
	})
	let calls = 0
	signal.decryptBehavior = () => {
		calls += 1
		if (calls === 1) {
			return historyProto()
		}

		throw new SignalError('replayed-message', 'stub: the ratchet key was consumed by the first delivery')
	}
	port.inject(msgNode(B_JID, 'HIST-1'))
	await waitFor(() => processorCalls === 1, 'processor refused the notification')
	for (let i = 0; i < 3; i++) {
		port.inject(msgNode(B_JID, 'HIST-1'))
	}

	await waitFor(() => events.decryptFailure.length === 3, 'three redeliveries surfaced')
	await settle(200)
	assert.equal(events.escalation.length, 0, 'no escalation over a refused notification')
	assert.deepEqual(signal.resetPeerIds, [], 'the healthy session is never reset')
	assert.ok(retryReceipts(port).length >= 1, 'the recoverable record draws the bundled retry receipt')
	service.dispose()
})

test('HB-609 add. 44: a handled history-sync notification records dedup — the redelivery is not reprocessed', async () => {
	let processorCalls = 0
	const { signal, port, events, service } = makeService({
		serviceOptions: {
			historySyncProcessor: {
				handleNotification: async () => {
					processorCalls += 1
					return true
				}
			}
		}
	})
	signal.decryptBehavior = () => historyProto()
	port.inject(msgNode(B_JID, 'HIST-2'))
	await waitFor(() => processorCalls === 1, 'processor handled the notification')
	port.inject(msgNode(B_JID, 'HIST-2'))
	await settle()
	assert.equal(processorCalls, 1, 'the redelivery is deduped before decryption')
	assert.equal(signal.decryptCalls, 1)
	assert.equal(events.upserts.length, 0, 'a notification never commits as a chat message')
	service.dispose()
})

// ---- HB-630 addendum 1: failure counter key canonicalisation ------------------

test('HB-630 add. 1: a cross-form success breaks the failure run of a linked peer', async () => {
	const { signal, port, events, service } = makeService()
	port.identity.link(B_JID, B_LID)
	let behavior = 'fail'
	signal.decryptBehavior = () => {
		if (behavior === 'fail') {
			throw new SignalError('decrypt-failed', 'stub failure')
		}

		return buildOutgoing({ text: 'ok' }).protoBytes
	}
	port.inject(msgNode(B_LID, 'F-1'))
	port.inject(msgNode(B_LID, 'F-2'))
	await waitFor(() => events.decryptFailure.length === 2, 'two LID-form failures')
	behavior = 'ok'
	port.inject(msgNode(B_JID, 'OK-1'))
	await waitFor(() => events.upserts.length === 1, 'PN-form success committed')
	behavior = 'fail'
	port.inject(msgNode(B_LID, 'F-3'))
	await waitFor(() => events.decryptFailure.length === 3, 'third failure surfaced')
	await settle(200)
	assert.equal(events.escalation.length, 0, 'non-consecutive failures never escalate')
	assert.deepEqual(signal.resetPeerIds, [])
	service.dispose()
})

test('HB-630 add. 1: alternating-form failures of one linked peer share one counter and escalate', async () => {
	const { signal, port, events, service } = makeService()
	port.identity.link(B_JID, B_LID)
	signal.decryptBehavior = () => {
		throw new SignalError('decrypt-failed', 'stub failure')
	}
	port.inject(msgNode(B_LID, 'A-1'))
	port.inject(msgNode(B_JID, 'A-2'))
	port.inject(msgNode(B_LID, 'A-3'))
	await waitFor(() => events.escalation.length === 1, 'the shared counter reaches the threshold')
	await settle(200)
	// HB-1045: the escalation resets the per-device session slot.
	assert.deepEqual(signal.resetPeerIds, ['628222.0'])
	service.dispose()
})

// ---- HB-698 addendum 15: post-await disposed re-checks -------------------------

test('HB-698 add. 15: dispose during the recovery bundle build stops the reset and the retry receipt', async () => {
	const { signal, port, events, service } = makeService()
	const bundleGate = gate()
	let bundleCalls = 0
	signal.ownBundleBehavior = async () => {
		bundleCalls += 1
		await bundleGate.promise
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}
	signal.decryptBehavior = () => {
		throw new SignalError('decrypt-failed', 'stub failure')
	}
	for (const id of ['R-1', 'R-2', 'R-3']) {
		port.inject(msgNode(B_JID, id))
	}

	await waitFor(() => bundleCalls === 1, 'recovery bundle build in flight')
	service.dispose()
	bundleGate.release()
	await settle(200)
	assert.deepEqual(signal.resetPeerIds, [], 'no reset from a dead service')
	assert.equal(retryReceipts(port).length, 0)
	assert.equal(events.sessionResetFailed.length, 0)
})

test('HB-698 add. 15: dispose during the load-phase bundle build stops the retry receipt', async () => {
	const { signal, port, events, service } = makeService()
	const bundleGate = gate()
	let bundleCalls = 0
	signal.ownBundleBehavior = async () => {
		bundleCalls += 1
		await bundleGate.promise
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}
	signal.decryptBehavior = () => {
		throw new SignalError('no-session', 'stub: no session record')
	}
	port.inject(msgNode(B_JID, 'L-1'))
	await waitFor(() => bundleCalls === 1, 'load-phase bundle build in flight')
	service.dispose()
	bundleGate.release()
	await settle(200)
	assert.equal(retryReceipts(port).length, 0, 'no receipt from a dead service')
	assert.equal(events.sessionResetFailed.length, 0)
})

test('HB-698 add. 15: dispose during group distribution processing commits and emits nothing', async () => {
	const { signal, port, events, service, store } = makeService()
	const distGate = gate()
	let distCalls = 0
	signal.distributionBehavior = async () => {
		distCalls += 1
		await distGate.promise
	}
	signal.decryptBehavior = () => buildSenderKeyDistributionProto(GROUP, new Uint8Array([1, 2, 3]))
	port.inject(msgNode(B_JID, 'DIST-1'))
	await waitFor(() => distCalls === 1, 'distribution processing in flight')
	service.dispose()
	distGate.release()
	await settle(200)
	assert.equal(events.upserts.length, 0, 'no upsert from a dead service')
	assert.equal(receipts(port).length, 0)
	assert.equal(store.getInbound(B_JID, 'DIST-1'), undefined, 'nothing committed')
})

test('HB-698 add. 15: dispose during the retry-limit reset stops the retry-not-found emit', async () => {
	const { signal, port, events, service } = makeService()
	await service.send(B_JID, { text: 'tersimpan' }, { messageId: 'CAP-1' })
	let infoCalls = 0
	const infoGate = gate()
	let gateArmed = false
	signal.peerSessionInfoBehavior = async () => {
		infoCalls += 1
		if (gateArmed) {
			await infoGate.promise
		}

		return { registrationId: 1, baseKey: 'base-key' }
	}
	const receiptNode = () => ({ tag: 'receipt', attrs: { from: B_JID, id: 'CAP-1', type: 'retry' } })
	for (let i = 0; i < 5; i++) {
		port.inject(receiptNode())
	}

	await waitFor(() => port.sent.filter((node) => node.tag === 'message').length >= 6, 'five re-sends left')
	await settle(200)
	gateArmed = true
	const callsBefore = infoCalls
	port.inject(receiptNode())
	await waitFor(() => infoCalls > callsBefore, 'retry-limit session check in flight')
	service.dispose()
	infoGate.release()
	await settle(200)
	assert.equal(events.retryNotFound.filter((event) => event.reason === 'retry-limit').length, 0, 'no emit from a dead service')
})

// ---- HB-1006: newsletter onContent ---------------------------------------------

test('HB-1006: a committed newsletter plaintext post invokes onContent like the signal path', async () => {
	const { port, events, service } = makeService()
	const hookCalls = []
	service.onContent = (info) => hookCalls.push(info)
	port.inject({
		tag: 'message',
		attrs: { from: CHANNEL, id: 'CH-1', type: 'text', participant: B_JID },
		content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'channel post' }) }]
	})
	await waitFor(() => events.upserts.length === 1, 'channel post committed')
	assert.equal(hookCalls.length, 1, 'the hook consumer sees the committed channel post')
	assert.equal(hookCalls[0].message.chatId, CHANNEL)
	assert.equal(hookCalls[0].parsed.content.text, 'channel post')
	service.dispose()
})

// ---- HB-627 addendum 5: durable check sender match -----------------------------

test('HB-627 add. 5: another group participant with the same id is decrypted and committed, not swallowed', async () => {
	const { signal, port, events, service } = makeService()
	signal.groupDecryptBehavior = (body) => buildOutgoing({ text: `from-${new TextDecoder().decode(body)}` }).protoBytes
	port.inject(groupNode(B_JID, 'G-SAME'))
	await waitFor(() => events.upserts.length === 1, 'first participant committed')
	service.dispose()
	// A fresh service over a store holding only the first author's
	// record: only the durable check can recognise anything now.
	const store = new MemoryMessageStore()
	store.upsert(GROUP, {
		id: 'G-SAME',
		chatId: GROUP,
		from: B_JID,
		fromMe: false,
		content: { text: 'from-G-SAME' },
		timestamp: 1
	})
	const restarted = makeService({ store })
	restarted.signal.groupDecryptBehavior = () => buildOutgoing({ text: 'second author' }).protoBytes
	restarted.port.inject(groupNode(C_JID, 'G-SAME'))
	await waitFor(() => restarted.events.upserts.length === 1, 'the second author is committed')
	assert.equal(restarted.signal.groupDecryptCalls, 1, 'the stanza was decrypted, not swallowed pre-decrypt')
	assert.equal(restarted.events.upserts[0].from, C_JID)
	assert.equal(receipts(restarted.port).length, 1, 'the receipt follows the commit')
	// Control: the SAME author redelivered post-restart is still
	// recognised by the durable check and not re-decrypted.
	restarted.port.inject(groupNode(C_JID, 'G-SAME'))
	await settle()
	assert.equal(restarted.signal.groupDecryptCalls, 1)
	assert.equal(restarted.events.upserts.length, 1)
	restarted.service.dispose()
})

// ---- HB-676 addendum 28: async store / secret ----------------------------------

test('HB-676 add. 28: an async commit rejection is a commit failure — no receipt, no announce, redelivery commits', async () => {
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		class AsyncFlakyStore extends MemoryMessageStore {
			constructor() {
				super()
				this.failOnce = true
			}

			async upsert(chatId, message) {
				if (this.failOnce) {
					this.failOnce = false
					throw new Error('stub async commit failure')
				}

				super.upsert(chatId, message)
			}
		}

		const { port, events, service } = makeService({ store: new AsyncFlakyStore() })
		port.inject(msgNode(B_JID, 'ASYNC-1'))
		await waitFor(() => events.commitFailed.length === 1, 'async commit failure surfaced')
		assert.equal(events.upserts.length, 0)
		assert.equal(receipts(port).length, 0, 'no receipt for an uncommitted message')
		port.inject(msgNode(B_JID, 'ASYNC-1'))
		await waitFor(() => events.upserts.length === 1, 'redelivery commits once the store recovers')
		assert.equal(receipts(port).length, 1)
		service.dispose()
		await settle()
		assert.deepEqual(unhandled, [], 'no unhandled rejection escapes')
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-676 add. 28: an async getInbound resolving undefined does not swallow the stanza', async () => {
	class AsyncReadStore extends MemoryMessageStore {
		async getInbound(chatId, id) {
			return super.getInbound(chatId, id)
		}

		async get(chatId, id) {
			return super.get(chatId, id)
		}
	}

	const { signal, port, events, service } = makeService({ store: new AsyncReadStore() })
	port.inject(msgNode(B_JID, 'ASYNC-2'))
	await waitFor(() => events.upserts.length === 1, 'the stanza decrypts and commits')
	assert.equal(signal.decryptCalls, 1)
	assert.equal(receipts(port).length, 1)
	service.dispose()
})

test('HB-676 add. 28: readMessages awaits an async store and never fabricates a receipt', async () => {
	class AsyncGetStore extends MemoryMessageStore {
		async get(chatId, id) {
			return super.get(chatId, id)
		}
	}

	const store = new AsyncGetStore()
	MemoryMessageStore.prototype.upsert.call(store, B_JID, {
		id: 'IN-READ',
		chatId: B_JID,
		from: B_JID,
		fromMe: false,
		content: { text: 'halo' },
		timestamp: 1
	})
	const { port, service } = makeService({ store })
	const sent = await service.readMessages(B_JID, ['IN-READ', 'IN-MISSING'])
	assert.equal(sent, 1, 'only the committed id is receipted')
	assert.equal(port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'read').length, 1)
	service.dispose()

	// A synchronous store keeps the synchronous count.
	const sync = makeService()
	assert.equal(sync.service.readMessages(B_JID, ['NOPE']), 0)
	sync.service.dispose()
})

test('HB-676 add. 28: an async botMessageSecret resolver opens the payload', async () => {
	const { port, events, service } = makeService({
		serviceOptions: { botMessageSecret: async () => botKeyBytes }
	})
	port.inject(botOnlyNode('BOT-ASYNC'))
	await waitFor(() => events.metaAi.length === 1, 'the async-resolved secret decrypts the payload')
	assert.equal(events.decryptFailure.length, 0)
	assert.equal(receipts(port).length, 1)
	service.dispose()
})

// ---- HB-742 addendum 2: byte walk depth ----------------------------------------

test('HB-742 add. 2: a leaf nested past depth 32 still counts against the receive-queue byte budget', async () => {
	const { signal, port, events, service } = makeService()
	const decryptGate = gate()
	let gated = true
	signal.decryptBehavior = async () => {
		if (gated) {
			await decryptGate.promise
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}
	port.inject(msgNode(B_JID, 'Q-0'))
	const bigBody = new Uint8Array(1024 * 1024)
	const nested = (id) => {
		let node = { tag: 'leaf', attrs: {}, content: bigBody }
		for (let depth = 0; depth < 40; depth++) {
			node = { tag: 'wrap', attrs: {}, content: [node] }
		}

		return { tag: 'message', attrs: { from: B_JID, id, type: 'text' }, content: [node] }
	}

	for (let i = 1; i <= 20; i++) {
		port.inject(nested(`Q-${i}`))
	}

	assert.ok(events.overflow.length >= 10, `deep subtrees count their bytes (overflow=${events.overflow.length})`)
	gated = false
	decryptGate.release()
	await settle(200)
	service.dispose()
})

// ---- HB-1011 addendum 1: malformed peerSessionInfo -----------------------------

test('HB-1011 add. 1: a malformed peerSessionInfo answer never resets the session', async () => {
	const { signal, port, service } = makeService()
	await service.send(B_JID, { text: 'tersimpan' }, { messageId: 'MAL-1' })
	signal.peerSessionInfoBehavior = async () => ({ registrationId: '999', baseKey: 'base-key' })
	const registration = new Uint8Array([0, 0, 0x04, 0xd2])
	port.inject({
		tag: 'receipt',
		attrs: { from: B_JID, id: 'MAL-1', type: 'retry' },
		content: [{ tag: 'registration', attrs: {}, content: registration }]
	})
	await waitFor(() => port.sent.filter((node) => node.tag === 'message').length >= 2, 'the re-send still leaves')
	await settle()
	assert.deepEqual(signal.resetPeerIds, [], 'non-numeric evidence resets nothing')

	// Control: a well-formed mismatch still resets.
	await service.send(B_JID, { text: 'kedua' }, { messageId: 'MAL-2' })
	signal.peerSessionInfoBehavior = async () => ({ registrationId: 777, baseKey: 'base-key' })
	port.inject({
		tag: 'receipt',
		attrs: { from: B_JID, id: 'MAL-2', type: 'retry' },
		content: [{ tag: 'registration', attrs: {}, content: registration }]
	})
	// HB-1045: one reset event deletes both session candidates.
	await waitFor(() => signal.resetPeerIds.length === 2, 'the genuine mismatch resets')
	service.dispose()
})

// ---- HB-1013: username mapping --------------------------------------------------

test('HB-1013: a 1:1 stanza username maps to remoteJidUsername; absence and malformed values map to nothing', async () => {
	const { port, events, service } = makeService()
	port.inject(msgNode(B_JID, 'U-1', { username: 'peer.name' }))
	await waitFor(() => events.upserts.length === 1, 'first message committed')
	assert.equal(events.upserts[0].remoteJidUsername, 'peer.name')
	assert.equal(events.upserts[0].participantUsername, undefined)
	port.inject(msgNode(B_JID, 'U-2'))
	await waitFor(() => events.upserts.length === 2, 'second message committed')
	assert.equal(events.upserts[1].remoteJidUsername, undefined, 'no attribute, no field')
	port.inject(msgNode(B_JID, 'U-3', { username: 'bad name' }))
	await waitFor(() => events.upserts.length === 3, 'third message committed')
	assert.equal(events.upserts[2].remoteJidUsername, undefined, 'a malformed attribute is dropped, the message is not')
	service.dispose()
})

test('HB-1013: group participant_username maps to participantUsername; an own echo maps peer_recipient_username', async () => {
	const { port, events, service } = makeService()
	port.inject(groupNode(B_JID, 'U-G1', { participant_username: 'member.name' }))
	await waitFor(() => events.upserts.length === 1, 'group message committed')
	assert.equal(events.upserts[0].participantUsername, 'member.name')
	assert.equal(events.upserts[0].remoteJidUsername, undefined)
	port.inject(msgNode(SELF, 'U-ECHO', { recipient: B_JID, username: 'own.name', peer_recipient_username: 'peer.name' }))
	await waitFor(() => events.upserts.length === 2, 'own echo committed')
	assert.equal(events.upserts[1].chatId, B_JID)
	assert.equal(events.upserts[1].remoteJidUsername, 'peer.name', 'the recipient peer username, never our own')
	service.dispose()
})

// ---- HB-811 addendum 1: empty participant fallback ------------------------------

test('HB-811 add. 1: a group retry receipt with participant empty falls back to from', async () => {
	const { port, events, service } = makeService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	const framesBefore = port.sent.filter((node) => node.tag === 'message' && node.attrs.to === B_JID).length
	port.inject({ tag: 'receipt', attrs: { from: B_JID, to: GROUP, participant: '', id: 'G-EMPTY', type: 'retry' } })
	await waitFor(
		() => port.sent.filter((node) => node.tag === 'message' && node.attrs.to === B_JID).length === framesBefore + 1,
		'the recorded member is re-sent the distribution'
	)
	assert.equal(events.retryNotFound.length, 0, 'no silent drop, no missing-record answer')
	service.dispose()
})

// ---- HB-698 addendum 4 (integration): post-commit announce across restart -----

test('HB-698 add. 4: dispose+restart during the decrypt still announces the committed stanza exactly once', async () => {
	const { signal, port, events, service } = makeService()
	const decryptGate = gate()
	let decryptStarted = false
	signal.decryptBehavior = async () => {
		decryptStarted = true
		await decryptGate.promise
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}
	port.inject(msgNode(B_JID, 'RESTART-1'))
	await waitFor(() => decryptStarted, 'decrypt in flight')
	service.dispose()
	service.start()
	decryptGate.release()
	// The decrypt consumed the key material and the commit dedups
	// the id: suppressing the announce for the stale generation
	// would lose the message silently, because the redelivery is
	// deduped and never re-announced.
	await waitFor(() => events.upserts.length === 1, 'committed stanza announced after the restart')
	assert.equal(events.upserts[0].id, 'RESTART-1')
	assert.equal(receipts(port).length, 1, 'the delivery receipt is sent by the restarted service')
	port.inject(msgNode(B_JID, 'RESTART-1'))
	await settle(60)
	assert.equal(events.upserts.length, 1, 'the redelivery is deduped, never announced twice')
	service.dispose()
})
