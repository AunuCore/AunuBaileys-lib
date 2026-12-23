// fix320-g38.test.mjs — batch 3.0.20 group G38 (run-2742, focus 0
// messages-recv decrypt/retry) regressions: the retry-receipt
// bundle parser re-reading live tag/content getters past its own
// validation (HB-1004 addendum 168), the stored-record snapshot
// aliasing host content so a throwing getter silenced every
// retry outcome (HB-1004 addendum 169), the alternate-form
// decrypt loop swallowing a lock-timeout into a strike
// (HB-549 addendum 16), the pending bot payload retry answering
// false on a store throw without consulting the sender map
// (HB-1038 addendum 2) and running generation-blind past a
// restart (HB-698 addendum 32), the missing-address emit echoing
// overlong identifiers whole (HB-982 addendum 92), and the
// receive-queue key splitting one sender's two unlinked address
// forms (HB-1042). Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_LID = '123456789@lid'
const PEER_C = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'

const settle = (ms = 90) => new Promise((resolve) => setTimeout(resolve, ms))
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

function baseSignal(opts = {}) {
	const plaintext = buildMessageProto({ text: 'hi' })
	return {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
}

function basePort(opts = {}) {
	return {
		signal: baseSignal(opts),
		identity: opts.identity ?? new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				handler(node)
			}
		}
	}
}

function makeService(opts = {}) {
	const port = opts.port ?? basePort(opts)
	const bus = new TypedBus()
	const ev = { upsert: [], decryptFail: [], escalation: [], retryNotFound: [], metaAi: [], unresolvable: [], receiptFailed: [], deadLetter: [] }
	bus.on('messages.dead-letter', (e) => ev.deadLetter.push(e))
	bus.on('messages.upsert', (e) => ev.upsert.push(e.message))
	bus.on('messages.decrypt-failure', (e) => ev.decryptFail.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => ev.escalation.push(e))
	bus.on('messages.retry-not-found', (e) => ev.retryNotFound.push(e))
	bus.on('messages.meta-ai', (e) => ev.metaAi.push(e))
	bus.on('messages.retry-unresolvable', (e) => ev.unresolvable.push(e))
	bus.on('messages.receipt-failed', (e) => ev.receiptFailed.push(e))
	const service = new MessagesService(port, bus, { sleep: async () => {}, ...(opts.store ? { store: opts.store } : {}), ...(opts.serviceOptions ?? {}) })
	service.start()
	return { port, bus, ev, service }
}

const encNode = (attrs, type = 'msg', body = new Uint8Array([9, 9, 9]), extra = []) => ({ tag: 'message', attrs, content: [{ tag: 'enc', attrs: { v: '2', type }, content: body }, ...extra] })
const beBytes = (value, length) => {
	const buf = Buffer.alloc(length)
	buf.writeUIntBE(value, 0, length)
	return new Uint8Array(buf)
}
const retryReceipts = (port) => port.sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry').length
const deliveryReceipts = (port) => port.sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === undefined).length
const failCodes = (ev) => ev.decryptFail.map((e) => e.code)

// ---- HB-982 addendum 92: missing-address emit caps ---------------------------

test('HB-982 addendum 92: the missing-address emit carries capped identifiers, never the overlong chat/id whole (fix320-missing-address-caps)', async () => {
	const overlongId = makeService()
	overlongId.port.inject(encNode({ from: PEER, id: 'x'.repeat(200000) }))
	await settle()
	assert.deepEqual(failCodes(overlongId.ev), ['messages/missing-address'])
	assert.equal(overlongId.ev.decryptFail[0].id.length, 0)
	assert.equal(overlongId.ev.decryptFail[0].chatId, PEER)
	overlongId.service.dispose()

	const overlongChat = makeService()
	overlongChat.port.inject(encNode({ from: '9'.repeat(200000) + '@s.whatsapp.net', id: 'A1' }))
	await settle()
	assert.deepEqual(failCodes(overlongChat.ev), ['messages/missing-address'])
	assert.equal(overlongChat.ev.decryptFail[0].chatId.length, 0)
	assert.equal(overlongChat.ev.decryptFail[0].id, 'A1')
	overlongChat.service.dispose()

	// Control: a blank id echoes as absent under the same code,
	// and a whitespace-bearing id is capped the same way.
	const blank = makeService()
	blank.port.inject(encNode({ from: PEER, id: '' }))
	await settle()
	assert.deepEqual(failCodes(blank.ev), ['messages/missing-address'])
	assert.equal(blank.ev.decryptFail[0].id.length, 0)
	assert.equal(blank.ev.decryptFail[0].chatId, PEER)
	blank.service.dispose()

	const spaced = makeService()
	spaced.port.inject(encNode({ from: PEER, id: 'a b' }))
	await settle()
	assert.deepEqual(failCodes(spaced.ev), ['messages/missing-address'])
	assert.equal(spaced.ev.decryptFail[0].id.length, 0)
	spaced.service.dispose()
})

// ---- HB-549 addendum 16: alternate-form loop keeps liveness ------------------

test('HB-549 addendum 16: a lock-timeout on the alternate form stays a liveness failure, never a strike (fix320-fallback-liveness)', async () => {
	// Canonical form fails decrypt-failed, the linked alternate
	// times out: the timeout is the outcome — surfaced as
	// liveness, no escalation, no reset, no retry receipt.
	const identity = new IdentityMap()
	identity.link(PEER, PEER_LID)
	let resets = 0
	const s = makeService({
		identity,
		signal: {
			decryptFromPeer: async (peerId) => {
				if (peerId === 'lid-123456789.0') {
					throw new SignalError('lock-timeout', 'decrypt lock timed out')
				}

				throw new SignalError('decrypt-failed', 'mac mismatch')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	for (const id of ['F1', 'F2', 'F3']) {
		s.port.inject(encNode({ from: PEER, id }))
		await settle(70)
	}

	assert.deepEqual(failCodes(s.ev), ['signal/lock-timeout', 'signal/lock-timeout', 'signal/lock-timeout'])
	assert.equal(s.ev.escalation.length, 0)
	assert.equal(resets, 0)
	assert.equal(retryReceipts(s.port), 0)
	s.service.dispose()

	// Group arm: canonical no-sender-key, alternate lock-timeout —
	// the liveness outcome wins over the validation outcome.
	const groupIdentity = new IdentityMap()
	groupIdentity.link(PEER, PEER_LID)
	const g = makeService({
		identity: groupIdentity,
		signal: {
			decryptFromGroup: async (_chatId, peerId) => {
				if (peerId === 'lid-123456789.0') {
					throw new SignalError('lock-timeout', 'decrypt lock timed out')
				}

				throw new SignalError('no-sender-key', 'no sender key state')
			}
		}
	})
	g.port.inject(encNode({ from: GROUP, participant: PEER, id: 'G1' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.deepEqual(failCodes(g.ev), ['signal/lock-timeout'])
	assert.equal(g.ev.escalation.length, 0)
	g.service.dispose()

	// Control: both forms decrypt-failed — the strike is real and
	// the third failure escalates exactly as before.
	const bothIdentity = new IdentityMap()
	bothIdentity.link(PEER, PEER_LID)
	let bothResets = 0
	const both = makeService({
		identity: bothIdentity,
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('decrypt-failed', 'mac mismatch')
			},
			resetPeer: async () => {
				bothResets += 1
			}
		}
	})
	for (const id of ['F1', 'F2', 'F3']) {
		both.port.inject(encNode({ from: PEER, id }))
		await settle(70)
	}

	assert.deepEqual(failCodes(both.ev), ['signal/decrypt-failed', 'signal/decrypt-failed', 'signal/decrypt-failed'])
	assert.equal(both.ev.escalation.length, 1)
	assert.equal(bothResets, 1)
	both.service.dispose()

	// Control: canonical lock-timeout never escalates either.
	const canonIdentity = new IdentityMap()
	canonIdentity.link(PEER, PEER_LID)
	const canon = makeService({
		identity: canonIdentity,
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('lock-timeout', 'decrypt lock timed out')
			}
		}
	})
	for (const id of ['F1', 'F2', 'F3']) {
		canon.port.inject(encNode({ from: PEER, id }))
		await settle(70)
	}

	assert.deepEqual(failCodes(canon.ev), ['signal/lock-timeout', 'signal/lock-timeout', 'signal/lock-timeout'])
	assert.equal(canon.ev.escalation.length, 0)
	canon.service.dispose()
})

// ---- HB-1004 addendum 168: bundle parse pins tag/content ---------------------

const bundleKeysNode = (signatureNode) => ({
	tag: 'keys',
	attrs: {},
	content: [
		{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
		{ tag: 'identity', attrs: {}, content: pub(11) },
		{
			tag: 'skey',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
				{ tag: 'value', attrs: {}, content: pub(7) },
				signatureNode
			]
		},
		{
			tag: 'prekey',
			attrs: {},
			content: [
				{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
				{ tag: 'value', attrs: {}, content: pub(10) }
			]
		}
	]
})
const bundleReceipt = (keysNode) => ({
	tag: 'receipt',
	attrs: { from: PEER, id: 'R1', type: 'retry' },
	content: [{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) }, keysNode]
})

test('HB-1004 addendum 168: the retry bundle parser validates the bytes it pinned, not a later getter flip (fix320-bundle-parse-pinned)', async () => {
	// Control: a stable bundle injects with its signature intact.
	const stableInjected = []
	const stable = makeService({ signal: { processPeerBundle: async (_peerId, bundle) => stableInjected.push(bundle) } })
	stable.port.inject(bundleReceipt(bundleKeysNode({ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) })))
	await settle()
	assert.equal(stableInjected.length, 1)
	assert.ok([...stableInjected[0].signedPreKey.signature].every((b) => b === 9))
	stable.service.dispose()

	// Signature content flips to all-zero after the third read:
	// the pinned first read is what validates and injects.
	const flipInjected = []
	let sigReads = 0
	const flipSig = { tag: 'signature', attrs: {} }
	Object.defineProperty(flipSig, 'content', {
		enumerable: true,
		get() {
			sigReads += 1
			return sigReads <= 3 ? new Uint8Array(64).fill(9) : new Uint8Array(64).fill(0)
		}
	})
	const flip = makeService({ signal: { processPeerBundle: async (_peerId, bundle) => flipInjected.push(bundle) } })
	flip.port.inject(bundleReceipt(bundleKeysNode(flipSig)))
	await settle()
	assert.equal(sigReads, 1)
	assert.equal(flipInjected.length, 1)
	assert.ok([...flipInjected[0].signedPreKey.signature].every((b) => b === 9))
	flip.service.dispose()

	// The <keys> tag flips after its first read: the pinned tag
	// keeps the valid bundle instead of dropping it.
	const tagInjected = []
	let tagReads = 0
	const flipKeys = bundleKeysNode({ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) })
	Object.defineProperty(flipKeys, 'tag', {
		enumerable: true,
		get() {
			tagReads += 1
			return tagReads === 1 ? 'keys' : 'registration'
		}
	})
	const tagFlip = makeService({ signal: { processPeerBundle: async (_peerId, bundle) => tagInjected.push(bundle) } })
	tagFlip.port.inject(bundleReceipt(flipKeys))
	await settle()
	assert.equal(tagReads, 1)
	assert.equal(tagInjected.length, 1)
	tagFlip.service.dispose()

	// An all-zero signature stated plainly is still refused: the
	// pin never weakens the shape validation behind it.
	const zeroInjected = []
	const zero = makeService({ signal: { processPeerBundle: async (_peerId, bundle) => zeroInjected.push(bundle) } })
	zero.port.inject(bundleReceipt(bundleKeysNode({ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(0) })))
	await settle()
	assert.equal(zeroInjected.length, 0)
	zero.service.dispose()
})

// ---- HB-1004 addendum 169: stored content snapshot ---------------------------

const retryFromPeer = (id) => ({ tag: 'receipt', attrs: { from: PEER, id, type: 'retry' }, content: [] })
const storedRecord = (content, extra = {}) => ({ id: 'M1', chatId: PEER, from: SELF, fromMe: true, content, timestamp: 1700000000000, ...extra })
const storeWith = (record) => ({
	upsert() {},
	get() {
		return record
	}
})
const noSessionSignal = {
	encryptForPeer: async () => {
		throw new SignalError('no-session', 'No session record')
	}
}

test('HB-1004 addendum 169: unreadable stored content answers not-in-store instead of silencing every retry outcome (fix320-stored-content-snapshot)', async () => {
	// Control: stable content re-sends, fails no-session, and
	// surfaces retry-unresolvable on every receipt.
	const stable = makeService({ store: storeWith(storedRecord({ text: 'hi' })), signal: noSessionSignal })
	for (let i = 0; i < 6; i++) {
		stable.port.inject(retryFromPeer('M1'))
		await settle(60)
	}

	assert.equal(stable.ev.unresolvable.length, 6)
	assert.equal(stable.ev.deadLetter.length, 6)
	assert.equal(stable.ev.retryNotFound.filter((e) => e.reason === 'retry-limit').length, 0)
	stable.service.dispose()

	// A content key whose getter throws: the record is no record,
	// answered observably per receipt, never silence.
	const boomContent = { text: 'hi' }
	Object.defineProperty(boomContent, 'boom', {
		enumerable: true,
		get() {
			throw new Error('boom getter')
		}
	})
	const boom = makeService({ store: storeWith(storedRecord(boomContent)), signal: noSessionSignal })
	for (let i = 0; i < 6; i++) {
		boom.port.inject(retryFromPeer('M1'))
		await settle(60)
	}

	assert.equal(boom.ev.retryNotFound.length, 6)
	assert.ok(boom.ev.retryNotFound.every((e) => e.reason === 'not-in-store'))
	assert.equal(boom.ev.unresolvable.length, 0)
	assert.equal(boom.ev.receiptFailed.length, 0)
	assert.equal(boom.service.deadLetters().length, 0)
	boom.service.dispose()

	// The text getter itself throws: same observable answer.
	const textContent = {}
	Object.defineProperty(textContent, 'text', {
		enumerable: true,
		get() {
			throw new Error('text getter boom')
		}
	})
	const textBoom = makeService({ store: storeWith(storedRecord(textContent)), signal: noSessionSignal })
	for (let i = 0; i < 6; i++) {
		textBoom.port.inject(retryFromPeer('M1'))
		await settle(60)
	}

	assert.equal(textBoom.ev.retryNotFound.length, 6)
	assert.ok(textBoom.ev.retryNotFound.every((e) => e.reason === 'not-in-store'))
	assert.equal(textBoom.ev.unresolvable.length, 0)
	assert.equal(textBoom.service.deadLetters().length, 0)
	textBoom.service.dispose()

	// A malformed messageSecret is no record either: a 16-byte or
	// non-bytes secret never rides into the re-send.
	for (const badSecret of [new Uint8Array(16).fill(3), 'not-bytes', 42]) {
		const bad = makeService({ store: storeWith(storedRecord({ text: 'hi' }, { messageSecret: badSecret })), signal: noSessionSignal })
		bad.port.inject(retryFromPeer('M1'))
		await settle(60)
		assert.equal(bad.ev.retryNotFound.length, 1)
		assert.equal(bad.ev.retryNotFound[0].reason, 'not-in-store')
		assert.equal(bad.ev.unresolvable.length, 0)
		bad.service.dispose()
	}

	// Control: a genuine 32-byte secret keeps the record live.
	const good = makeService({ store: storeWith(storedRecord({ text: 'hi' }, { messageSecret: new Uint8Array(32).fill(4) })), signal: noSessionSignal })
	good.port.inject(retryFromPeer('M1'))
	await settle(60)
	assert.equal(good.ev.unresolvable.length, 1)
	good.service.dispose()

	// Content readable exactly once: the validation snapshot
	// takes that one read, and every later consumer (re-send,
	// dead-letter record, rollback key) acts on snapshots —
	// no consumer reads the live getter past a validation
	// snapshot, so the outcome still surfaces whole.
	let textReads = 0
	const flipContent = {}
	Object.defineProperty(flipContent, 'text', {
		enumerable: true,
		get() {
			textReads += 1
			if (textReads > 1) {
				throw new Error('late flip')
			}

			return 'hi'
		}
	})
	const live = makeService({ store: storeWith(storedRecord(flipContent)), signal: noSessionSignal })
	live.port.inject(retryFromPeer('M1'))
	await settle(80)
	assert.ok(textReads >= 1)
	assert.equal(live.ev.unresolvable.length, 1)
	assert.equal(live.ev.deadLetter.length, 1)
	assert.equal(live.ev.receiptFailed.length, 0)
	live.service.dispose()
})

// ---- HB-1038 addendum 2 + HB-698 addendum 32: pending bot payload ------------

const SECRET = new Uint8Array(32).fill(9)
const botPayload = (text, id) => ({
	tag: 'msmsg',
	attrs: {},
	content: new Uint8Array(encryptMsmsgBotMessage({ plaintext: buildMessageProto({ text }), secret: SECRET, iv: new Uint8Array(12).fill(3), messageId: id, targetJid: SELF }))
})
const groupBotMsg = (participant, id, text) => encNode({ from: GROUP, participant, id }, 'skmsg', new Uint8Array([2]), [botPayload(text, id)])

test('HB-1038 addendum 2: a store throw on the pending retry consults the sender map instead of receipting the payload away (fix320-bot-pending-store-throw)', async () => {
	const inner = new MemoryMessageStore()
	let throwInbound = false
	const store = {
		upsert(chatId, message) {
			inner.upsert(chatId, message)
		},
		get(chatId, id) {
			return inner.get(chatId, id)
		},
		getInbound(chatId, id) {
			if (throwInbound) {
				throw new Error('store locked')
			}

			return inner.getInbound(chatId, id)
		}
	}
	let secretAvailable = false
	const s = makeService({ store, serviceOptions: { botMessageSecret: async () => (secretAvailable ? SECRET : undefined) } })
	s.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(80)
	assert.equal(s.ev.metaAi.length, 0)
	assert.equal(deliveryReceipts(s.port), 0)
	assert.equal(s.ev.upsert.length, 1)

	// Redelivery with the secret present but the inbound read
	// throwing: the map witness governs — the payload lands and
	// only then the receipt leaves.
	secretAvailable = true
	throwInbound = true
	s.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(80)
	assert.deepEqual(s.ev.metaAi.map((e) => e.payload?.text), ['payload B'])
	assert.equal(deliveryReceipts(s.port), 1)

	// A further redelivery under the same store failure does not
	// announce the payload twice.
	s.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(80)
	assert.deepEqual(s.ev.metaAi.map((e) => e.payload?.text), ['payload B'])
	s.service.dispose()

	// Control: a healthy store answers the same redelivery the
	// same way.
	let healthySecret = false
	const healthy = makeService({ serviceOptions: { botMessageSecret: async () => (healthySecret ? SECRET : undefined) } })
	healthy.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(80)
	healthySecret = true
	healthy.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(80)
	assert.deepEqual(healthy.ev.metaAi.map((e) => e.payload?.text), ['payload B'])
	assert.equal(deliveryReceipts(healthy.port), 1)
	healthy.service.dispose()
})

test('HB-698 addendum 32: a pending retry that outlives a restart stops without a duplicate announce or receipt (fix320-bot-pending-generation)', async () => {
	let mode = 'absent'
	let releaseGate
	let gateEntered = false
	const gatePromise = new Promise((resolve) => {
		releaseGate = resolve
	})
	const resolver = async () => {
		if (mode === 'absent') {
			return undefined
		}

		if (mode === 'gate') {
			gateEntered = true
			return gatePromise
		}

		return SECRET
	}
	const s = makeService({ serviceOptions: { botMessageSecret: resolver } })
	s.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(80)
	mode = 'gate'
	s.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	for (let i = 0; i < 50 && !gateEntered; i++) {
		await settle(10)
	}

	assert.equal(gateEntered, true)
	s.service.dispose()
	s.service.start()
	mode = 'present'
	s.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(100)
	assert.equal(s.ev.metaAi.length, 1)
	assert.equal(deliveryReceipts(s.port), 1)

	// The dead generation's gated retry now settles: it must not
	// announce or receipt a second time.
	releaseGate(SECRET)
	await settle(120)
	assert.deepEqual(s.ev.metaAi.map((e) => e.payload?.text), ['payload B'])
	assert.equal(deliveryReceipts(s.port), 1)
	s.service.dispose()

	// Control: without a restart the gated retry lands once.
	let controlMode = 'absent'
	let releaseControl
	let controlEntered = false
	const controlGate = new Promise((resolve) => {
		releaseControl = resolve
	})
	const controlResolver = async () => {
		if (controlMode === 'absent') {
			return undefined
		}

		if (controlMode === 'gate') {
			controlEntered = true
			return controlGate
		}

		return SECRET
	}
	const control = makeService({ serviceOptions: { botMessageSecret: controlResolver } })
	control.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	await settle(80)
	controlMode = 'gate'
	control.port.inject(groupBotMsg(PEER, 'B1', 'payload B'))
	for (let i = 0; i < 50 && !controlEntered; i++) {
		await settle(10)
	}

	assert.equal(controlEntered, true)
	controlMode = 'present'
	releaseControl(SECRET)
	await settle(120)
	assert.deepEqual(control.ev.metaAi.map((e) => e.payload?.text), ['payload B'])
	assert.equal(deliveryReceipts(control.port), 1)
	control.service.dispose()
})

// ---- HB-1042: receive-queue key consults participant_alt ---------------------

const distributionProto = () => buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([1, 2, 3]) } })
const queueSplitScenario = async (identity, distributionAlt, groupAlt) => {
	let distributionProcessed = false
	let gateEntered = false
	let releaseGate
	const gatePromise = new Promise((resolve) => {
		releaseGate = resolve
	})
	const s = makeService({
		identity,
		signal: {
			decryptFromPeer: async () => distributionProto(),
			decryptFromGroup: async () => {
				if (!distributionProcessed) {
					throw new SignalError('no-sender-key', 'no sender key state')
				}

				return buildMessageProto({ text: 'group hi' })
			},
			processGroupDistribution: async () => {
				gateEntered = true
				await gatePromise
				distributionProcessed = true
			}
		}
	})
	// Same-tick batch: both stanzas enqueue before either handler
	// runs, so the queue key is chosen before the distribution
	// stanza can teach the identity link.
	s.port.inject(encNode({ from: PEER, participant_alt: distributionAlt, id: 'D1' }))
	s.port.inject(encNode({ from: GROUP, participant: PEER_LID, participant_alt: groupAlt, id: 'G1' }, 'skmsg', new Uint8Array([2])))
	for (let i = 0; i < 50 && !gateEntered; i++) {
		await settle(10)
	}

	await settle(150)
	const during = { codes: failCodes(s.ev), upsertIds: s.ev.upsert.map((m) => m.id) }
	releaseGate()
	await settle(150)
	const afterRelease = { codes: failCodes(s.ev), upsertIds: s.ev.upsert.map((m) => m.id) }
	s.service.dispose()
	return { gateEntered, during, afterRelease }
}

test('HB-1042: the receive-queue key serialises one sender across its unlinked forms via participant_alt (fix320-receive-key-altform)', async () => {
	// Unlinked forms, complementary alt claims on both stanzas:
	// the group ciphertext waits behind the distribution and
	// decrypts once it lands — no no-sender-key, no redelivery.
	const unlinked = await queueSplitScenario(new IdentityMap(), PEER_LID, PEER)
	assert.equal(unlinked.gateEntered, true)
	assert.deepEqual(unlinked.during.codes, [])
	assert.deepEqual(unlinked.during.upsertIds, [])
	assert.deepEqual(unlinked.afterRelease.upsertIds, ['D1', 'G1'])

	// Control: a pre-linked identity map serialises the same way.
	const linked = new IdentityMap()
	linked.link(PEER, PEER_LID)
	const linkedRun = await queueSplitScenario(linked, PEER_LID, PEER)
	assert.deepEqual(linkedRun.during.codes, [])
	assert.deepEqual(linkedRun.afterRelease.upsertIds, ['D1', 'G1'])

	// A non-complementary alt claim (phone form naming another
	// phone form) is no pairing hint: the distribution keys on
	// its sender, the group stanza on its claimed phone form,
	// and the two do not serialise.
	const spoofed = await queueSplitScenario(new IdentityMap(), PEER_C, PEER_C)
	assert.deepEqual(spoofed.during.codes, ['signal/no-sender-key'])
	assert.deepEqual(spoofed.afterRelease.upsertIds, ['D1'])
})

test('no unhandled rejections escaped the G38 scenarios', async () => {
	await settle(50)
	assert.equal(unhandled, 0)
})
