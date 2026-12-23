// fix314-c2-recv.test.mjs — Batch C2 regression tests for release
// 3.0.14 (receive pipeline):
// - HB-1004 add. 3: anti-delete retained copy was shallow and the
//   dead-letter entry was live in its event/list.
// - HB-988 add. 4: the exported JID_DOMAIN table was mutable and
//   read live by the AD_JID decoder.
// - HB-1004 add. 10: resendTargetForDeleted skipped the chat
//   cross-check for a malformed stored chatId and aliased content.
// - HB-676 add. 23: an async onContent hook's rejection was
//   orphaned; the poll/anti-delete chains dropped previous's return.
// - HB-547 add. 2: a fractional lockTimeoutMs under 0.5 rounded
//   to a 0ms watchdog.
// - HB-1004 add. 23: getter-backed constructor options were
//   validated on one read and stored from a later one.
// - HB-1004 add. 33: recovery-bundle keyId getters and readMessages
//   id-element getters flipped between validation and use.
// - HB-1004 add. 40: PDO input getters, now/sleep getters,
//   port/bus method getters and the anti-delete chat getter.
// - HB-789 add. 3: the constructor validated only the send-side
//   signal methods.
// - HB-778 add. 1: store/botMessageSecret/historySyncProcessor
//   options were not validated at construction.
// - HB-899 add. 3: dispose() called unsubscribes unguarded.
// - HB-889 add. 1: start() was not atomic; a half-subscribed
//   service never completed subscribing on retry.
// - HB-1004 add. 25 (residue): getGroupMetadata read options.fresh
//   twice, defeating coalescing for a getter-backed options object.
// - HB-698 add. 16: dispose during the newsletter committed-check,
//   the 1:1 committed-check and the retry store lookup still
//   committed / decrypted / injected a bundle.
// - HB-1016: a throwing previous onContent hook blinded the
//   anti-delete watcher and the poll manager behind it.
// - HB-806 add. 1: malformed plain JID fields of buildPdoResendKeys
//   landed verbatim in the result keys.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { JID_DOMAIN } from '../dist/esm/kernel/codec/jid.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { AntiDeleteWatcher, resendTargetForDeleted } from '../dist/esm/services/anti-delete.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { PollManager } from '../dist/esm/services/poll.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const CHANNEL = '120363999@newsletter'
const enc = new TextEncoder()
const instantSleep = () => Promise.resolve()
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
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
/** Object whose named getter returns `first` once, then `later`. */
const flipProp = (object, name, first, later) => {
	let reads = 0
	Object.defineProperty(object, name, {
		enumerable: true,
		configurable: true,
		get() {
			reads += 1
			return reads === 1 ? first : later
		}
	})
	return object
}

class StubSignal {
	constructor() {
		this.decryptBehavior = undefined
		this.decryptCalls = 0
		this.injectCalls = 0
		this.ownBundleBehavior = undefined
		this.encryptBehavior = undefined
	}

	async resetPeer() {}
	async peerSessionInfo() {
		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		if (this.encryptBehavior !== undefined) return this.encryptBehavior(plaintext)
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(_peerId, _kind, body) {
		this.decryptCalls += 1
		if (this.decryptBehavior !== undefined) return this.decryptBehavior(body)
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {
		this.injectCalls += 1
	}

	async ownPreKeyBundle() {
		if (this.ownBundleBehavior !== undefined) return this.ownBundleBehavior()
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
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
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
		return { me: { id: SELF } }
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) handler(node)
	}

	handlerCount() {
		let total = 0
		for (const set of this.handlers.values()) total += set.size
		return total
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}
}

const makeService = (options = {}) => {
	const signal = options.signal ?? new StubSignal()
	const port = options.port ?? new FakePort(signal)
	const bus = options.bus ?? new TypedBus()
	const events = { upserts: [], deadLetters: [], retryNotFound: [] }
	bus.on('messages.upsert', (event) => events.upserts.push(event.message))
	bus.on('messages.dead-letter', (event) => events.deadLetters.push(event.entry))
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	const store = options.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep, ...options.serviceOptions })
	if (options.start !== false) service.start()
	return { signal, port, bus, events, service, store }
}

const msgNode = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode(id) }]
})
const protoText = (text) => new Uint8Array([0x0a, text.length, ...enc.encode(text)])

// ---- HB-1004 add. 3 ---------------------------------------------------------

test('HB-1004 add. 3: anti-delete retained copy is deep and handed out as a copy', () => {
	const messages = { onContent: undefined }
	let deletedPayload
	const watcher = new AntiDeleteWatcher(messages, (info) => {
		deletedPayload = info
	})
	const content = { extendedText: { text: 'original' } }
	const message = { id: 'A1', chatId: B_JID, from: B_JID, fromMe: false, content, timestamp: 1 }
	messages.onContent({ message, parsed: { content } })
	content.extendedText.text = 'mutated-after-commit'
	assert.equal(watcher.retained(B_JID, 'A1').content.extendedText.text, 'original')
	watcher.retained(B_JID, 'A1').content.extendedText.text = 'mutated-via-retained'
	assert.equal(watcher.retained(B_JID, 'A1').content.extendedText.text, 'original')
	messages.onContent({
		message: { ...message, id: 'D1' },
		parsed: { content: { delete: { key: { chat: B_JID, id: 'A1' } } } }
	})
	assert.equal(deletedPayload.message.content.extendedText.text, 'original')
	deletedPayload.message.content.extendedText.text = 'mutated-via-payload'
	assert.equal(watcher.retained(B_JID, 'A1').content.extendedText.text, 'original')
	watcher.stop()
})

test('HB-1004 add. 3: dead-letter event and list hand out copies, not the live entry', async () => {
	const { signal, events, service } = makeService()
	signal.encryptBehavior = () => {
		throw new SignalError('no-session', 'stub: no session')
	}
	await assert.rejects(service.send(B_JID, { text: 'gagal' }, { messageId: 'DL-1' }))
	assert.equal(events.deadLetters.length, 1)
	events.deadLetters[0].content.text = 'mutated-by-listener'
	assert.equal(service.deadLetters()[0].content.text, 'gagal')
	service.deadLetters()[0].content.text = 'mutated-via-list'
	assert.equal(service.deadLetters()[0].content.text, 'gagal')
	service.dispose()
})

// ---- HB-988 add. 4 ----------------------------------------------------------

test('HB-988 add. 4: JID_DOMAIN is frozen against host mutation', () => {
	assert.equal(Object.isFrozen(JID_DOMAIN), true)
	assert.throws(() => {
		JID_DOMAIN.LID = 99
	}, TypeError)
	assert.equal(JID_DOMAIN.LID, 1)
})

// ---- HB-1004 add. 10 --------------------------------------------------------

test('HB-1004 add. 10: resendTargetForDeleted rejects a malformed stored chatId and deep-copies content', () => {
	for (const chatId of [undefined, 123, '']) {
		assert.throws(
			() => resendTargetForDeleted({ chat: B_JID, deletedBy: B_JID, message: { chatId, content: { text: 'x' } } }),
			hasCode('runtime/anti-delete-invalid-info'),
			`chatId=${String(chatId)} must not bypass the cross-check`
		)
	}
	const content = { extendedText: { text: 'original' } }
	const target = resendTargetForDeleted({ chat: B_JID, deletedBy: B_JID, message: { chatId: B_JID, content } })
	target.content.extendedText.text = 'mutated'
	assert.equal(content.extendedText.text, 'original')
})

// ---- HB-676 add. 23 ---------------------------------------------------------

test('HB-676 add. 23: an async onContent rejection is not orphaned', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		const { port, events, service } = makeService()
		service.onContent = async () => {
			throw new Error('async hook boom')
		}
		port.inject(msgNode(B_JID, 'AH-1'))
		await waitFor(() => events.upserts.length === 1, 'message commits despite the hook')
		await settle(60)
		assert.equal(unhandled, 0)
		service.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('HB-676 add. 23: poll/anti-delete chains catch a previous async rejection', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		const messages = {
			onContent: async () => {
				throw new Error('previous async boom')
			},
			send: async () => ({ id: 'P1' })
		}
		const polls = new PollManager(messages)
		await polls.createPoll(GROUP, 'pilih', ['a', 'b'], { creatorJid: SELF })
		messages.onContent({
			message: { id: 'V1', chatId: GROUP, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 },
			parsed: { content: { pollVote: { pollKey: { chat: GROUP, id: 'P1' }, encPayload: new Uint8Array([1]), encIv: new Uint8Array(12) } } }
		})
		assert.equal(polls.failedVoteCount, 1, 'poll manager still processed the vote')
		const watcherMessages = {
			onContent: async () => {
				throw new Error('previous async boom')
			}
		}
		const watcher = new AntiDeleteWatcher(watcherMessages, () => {})
		watcherMessages.onContent({
			message: { id: 'M1', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 },
			parsed: { content: { text: 'x' } }
		})
		assert.equal(watcher.size, 1, 'watcher still retained the message')
		await settle(60)
		assert.equal(unhandled, 0)
		watcher.stop()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

// ---- HB-547 add. 2 ----------------------------------------------------------

test('HB-547 add. 2: a fractional lockTimeoutMs under 0.5 floors to a 1ms watchdog, not 0', async () => {
	const delays = []
	const realSetTimeout = globalThis.setTimeout
	globalThis.setTimeout = (callback, ms, ...rest) => {
		delays.push(ms)
		return realSetTimeout(callback, ms, ...rest)
	}
	try {
		const { signal, port, service } = makeService({ serviceOptions: { lockTimeoutMs: 0.4 } })
		const decryptGate = gate()
		signal.decryptBehavior = async () => {
			await decryptGate.promise
			return buildOutgoing({ text: 'satu' }).protoBytes
		}
		port.inject(msgNode(B_JID, 'F-1'))
		port.inject(msgNode(B_JID, 'F-2'))
		await settle(30)
		assert.ok(delays.includes(1), `watchdog delay floored to 1ms (saw ${JSON.stringify(delays)})`)
		assert.ok(!delays.includes(0), 'no 0ms watchdog')
		decryptGate.release()
		await settle(30)
		service.dispose()
	} finally {
		globalThis.setTimeout = realSetTimeout
	}
})

// ---- HB-1004 add. 23 --------------------------------------------------------

test('HB-1004 add. 23: getter-backed lockTimeoutMs/readReceiptsPrivacy are snapshotted once', async () => {
	const delays = []
	const realSetTimeout = globalThis.setTimeout
	globalThis.setTimeout = (callback, ms, ...rest) => {
		delays.push(ms)
		return realSetTimeout(callback, ms, ...rest)
	}
	try {
		const options = { sleep: instantSleep }
		flipProp(options, 'lockTimeoutMs', 5000, Number.NaN)
		flipProp(options, 'readReceiptsPrivacy', 'none', 'all')
		const signal = new StubSignal()
		const port = new FakePort(signal)
		const service = new MessagesService(port, new TypedBus(), options)
		service.start()
		const store = service.messageStore
		store.upsert(B_JID, { id: 'M1', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 })
		assert.equal(service.readMessages(B_JID, ['M1']), 1)
		const receipt = port.sent.find((node) => node.tag === 'receipt')
		assert.equal(receipt.attrs.type, 'read-self', "the validated 'none' is the stored value")
		const decryptGate = gate()
		signal.decryptBehavior = async () => {
			await decryptGate.promise
			return buildOutgoing({ text: 'satu' }).protoBytes
		}
		port.inject(msgNode(B_JID, 'G-1'))
		port.inject(msgNode(B_JID, 'G-2'))
		await settle(30)
		assert.ok(delays.includes(5000), `watchdog uses the validated 5000ms (saw ${JSON.stringify(delays)})`)
		decryptGate.release()
		await settle(30)
		service.dispose()
	} finally {
		globalThis.setTimeout = realSetTimeout
	}
})

// ---- HB-1004 add. 33 --------------------------------------------------------

test('HB-1004 add. 33: recovery bundle keyId getters cannot flip past validation', async () => {
	const { signal, port, service } = makeService()
	signal.ownBundleBehavior = async () => {
		const signed = { keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) }
		flipProp(signed, 'keyId', 7, 0x1234567)
		const oneTime = { keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }
		flipProp(oneTime, 'keyId', 9, -1)
		return { signedPreKey: signed, preKeys: [oneTime] }
	}
	signal.decryptBehavior = () => {
		throw new SignalError('no-session', 'stub: no session record')
	}
	port.inject(msgNode(B_JID, 'RK-1'))
	await waitFor(() => port.sent.some((node) => node.tag === 'receipt' && node.attrs.type === 'retry'), 'recovery retry receipt')
	const receipt = port.sent.find((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
	const keys = receipt.content.find((child) => child.tag === 'keys')
	const idOf = (tag) => [...keys.content.find((child) => child.tag === tag).content.find((child) => child.tag === 'id').content]
	assert.deepEqual(idOf('prekey'), [0, 0, 9])
	assert.deepEqual(idOf('skey'), [0, 0, 7])
	service.dispose()
})

test('HB-1004 add. 33: readMessages id-element getters cannot flip past validation', () => {
	const { port, service, store } = makeService()
	store.upsert(B_JID, { id: 'M1', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 })
	const ids = []
	flipProp(ids, '0', 'M1', 42)
	ids.length = 1
	assert.equal(service.readMessages(B_JID, ids), 1)
	const receipt = port.sent.find((node) => node.tag === 'receipt')
	assert.equal(receipt.attrs.id, 'M1')
	service.dispose()
})

// ---- HB-1004 add. 40 --------------------------------------------------------

test('HB-1004 add. 40: PDO input getters cannot flip past validation', () => {
	const input = { targetRemoteJid: B_JID, targetFromMe: true }
	flipProp(input, 'targetId', 'M1', '')
	const keys = buildPdoResendKeys(input)
	assert.equal(keys[0].id, 'M1')
	const ownFlipping = { targetId: 'M1', targetRemoteJid: B_JID }
	flipProp(ownFlipping, 'ownJids', [SELF], SELF)
	assert.doesNotThrow(() => buildPdoResendKeys(ownFlipping))
	const fromMeFlipping = { targetId: 'M1', targetRemoteJid: B_JID }
	flipProp(fromMeFlipping, 'targetFromMe', true, 'yes')
	assert.equal(buildPdoResendKeys(fromMeFlipping)[0].fromMe, true)
})

test('HB-1004 add. 40: now/sleep/port/bus getters are snapshotted at construction', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const realOnNode = port.onNode.bind(port)
	flipProp(port, 'onNode', realOnNode, 'not-a-function')
	const bus = new TypedBus()
	const realBusOn = bus.on.bind(bus)
	flipProp(bus, 'on', realBusOn, 'not-a-function')
	const options = {}
	flipProp(options, 'now', () => 1_700_000_000_000, 'not-a-function')
	flipProp(options, 'sleep', instantSleep, 'not-a-function')
	const service = new MessagesService(port, bus, options)
	assert.doesNotThrow(() => service.start(), 'start uses the snapshotted methods, not a raw TypeError')
	assert.equal(port.handlerCount(), 4, 'message/notification/receipt + the HB-1043 ack subscription')
	const store = service.messageStore
	store.upsert(B_JID, { id: 'M1', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 })
	assert.equal(service.readMessages(B_JID, ['M1']), 1)
	const receipt = port.sent.find((node) => node.tag === 'receipt')
	assert.equal(receipt.attrs.t, '1700000000', 'the injected clock survived construction')
	service.dispose()
})

test('HB-1004 add. 40: resendTargetForDeleted chat getter cannot retarget after the cross-check', () => {
	const info = { deletedBy: B_JID, message: { chatId: B_JID, content: { text: 'x' } } }
	let reads = 0
	Object.defineProperty(info, 'chat', {
		enumerable: true,
		get() {
			reads += 1
			return reads <= 3 ? B_JID : '628333@s.whatsapp.net'
		}
	})
	assert.equal(resendTargetForDeleted(info).chat, B_JID)
})

// ---- HB-789 add. 3 ----------------------------------------------------------

test('HB-789 add. 3: constructor validates the receive-side signal methods', () => {
	for (const missing of ['decryptFromPeer', 'decryptFromGroup', 'processGroupDistribution', 'resetPeer', 'ownPreKeyBundle', 'identityKeyPair', 'registrationId']) {
		const signal = new StubSignal()
		signal[missing] = undefined
		assert.throws(() => new MessagesService(new FakePort(signal), new TypedBus(), {}), hasCode('messages/invalid-input'), missing)
	}
	assert.doesNotThrow(() => new MessagesService(new FakePort(new StubSignal()), new TypedBus(), {}))
})

// ---- HB-778 add. 1 ----------------------------------------------------------

test('HB-778 add. 1: store/botMessageSecret/historySyncProcessor options are validated', () => {
	const build = (options) => () => new MessagesService(new FakePort(new StubSignal()), new TypedBus(), options)
	assert.throws(build({ store: {} }), hasCode('messages/invalid-input'))
	assert.throws(build({ store: { upsert: () => {} } }), hasCode('messages/invalid-input'))
	assert.throws(build({ botMessageSecret: 'not-a-function' }), hasCode('messages/invalid-input'))
	assert.throws(build({ historySyncProcessor: {} }), hasCode('messages/invalid-input'))
	assert.doesNotThrow(build({ store: new MemoryMessageStore(), botMessageSecret: () => undefined, historySyncProcessor: { handleNotification: async () => true } }))
})

// ---- HB-899 add. 3 ----------------------------------------------------------

test('HB-899 add. 3: dispose survives throwing unsubscribes and can restart', () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	let call = 0
	const realOnNode = port.onNode.bind(port)
	port.onNode = (tag, handler) => {
		const unsubscribe = realOnNode(tag, handler)
		call += 1
		if (call === 1) return 'not-a-function'
		if (call === 2) {
			return () => {
				unsubscribe()
				throw new Error('unsubscribe boom')
			}
		}
		return unsubscribe
	}
	const { service } = makeService({ signal, port, start: false })
	// HB-899 addendum 7: a non-function unsubscribe is refused
	// at subscribe time, structured — dispose never sees it.
	assert.throws(() => service.start(), (err) => err.code === 'messages/invalid-input')
	assert.doesNotThrow(() => service.start(), 'the next start subscribes cleanly')
	assert.doesNotThrow(() => service.dispose(), 'a throwing unsubscribe cannot abort dispose')
	assert.doesNotThrow(() => service.start(), 'restart is not stuck at the start guard')
	service.dispose()
})

// ---- HB-889 add. 1 ----------------------------------------------------------

test('HB-889 add. 1: a throwing subscription rolls back and a retry subscribes everything', () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const realOnNode = port.onNode.bind(port)
	let notificationAttempts = 0
	port.onNode = (tag, handler) => {
		if (tag === 'notification') {
			notificationAttempts += 1
			if (notificationAttempts === 1) throw new Error('subscribe boom')
		}
		return realOnNode(tag, handler)
	}
	const { service } = makeService({ signal, port, start: false })
	assert.throws(() => service.start(), /subscribe boom/)
	assert.equal(port.handlerCount(), 0, 'the installed message subscription was rolled back')
	assert.doesNotThrow(() => service.start())
	assert.equal(port.handlerCount(), 4, 'retry subscribed message/notification/receipt + ack (HB-1043)')
	service.dispose()
	assert.equal(port.handlerCount(), 0)
})

// ---- HB-1004 add. 25 residue --------------------------------------------------

test('HB-1004 add. 25 residue: getGroupMetadata fresh getter cannot defeat coalescing', async () => {
	let queries = 0
	const queryGate = gate()
	const port = {
		sendNode() {},
		onNode: () => () => {},
		state: () => 'registered',
		async query() {
			queries += 1
			await queryGate.promise
			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'group', attrs: { id: '111', subject: 'Grup' }, content: [] }]
			}
		}
	}
	const groups = new GroupsService(port)
	const options = {}
	flipProp(options, 'fresh', false, true)
	const first = groups.getGroupMetadata('111', options)
	const second = groups.getGroupMetadata('111')
	queryGate.release()
	const [a, b] = await Promise.all([first, second])
	assert.equal(queries, 1, 'the concurrent call coalesced onto the in-flight fetch')
	assert.equal(a.subject, 'Grup')
	assert.equal(b.subject, 'Grup')
})

// ---- HB-698 add. 16 ---------------------------------------------------------

test('HB-698 add. 16: dispose during the newsletter committed-check stops the commit', async () => {
	const upserts = []
	const lookupGate = gate()
	const store = {
		get: () => undefined,
		getInbound: () => lookupGate.promise.then(() => undefined),
		upsert: (_chat, message) => upserts.push(message.id)
	}
	const { port, events, service } = makeService({ store })
	port.inject({
		tag: 'message',
		attrs: { from: CHANNEL, id: 'N1', participant: B_JID },
		content: [{ tag: 'plaintext', attrs: {}, content: protoText('post') }]
	})
	await settle(20)
	service.dispose()
	lookupGate.release()
	await settle(40)
	assert.deepEqual(upserts, [], 'no commit from a dead service')
	assert.equal(events.upserts.length, 0)
})

test('HB-698 add. 16: dispose during the 1:1 committed-check stops the decrypt', async () => {
	const lookupGate = gate()
	const store = {
		get: () => undefined,
		getInbound: () => lookupGate.promise.then(() => undefined),
		upsert: () => {}
	}
	const { signal, port, service } = makeService({ store })
	port.inject(msgNode(B_JID, 'T2'))
	await settle(20)
	assert.equal(signal.decryptCalls, 0)
	service.dispose()
	lookupGate.release()
	await settle(40)
	assert.equal(signal.decryptCalls, 0, 'no decrypt from a dead service')
})

test('HB-698 add. 16: dispose during the retry store lookup stops the bundle injection', async () => {
	const lookupGate = gate()
	const store = {
		get: () => lookupGate.promise.then(() => undefined),
		getInbound: () => undefined,
		upsert: () => {}
	}
	const bundleChildren = [
		{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 0, 7]) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(3) },
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 1]) },
						{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(4) },
						{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(5) }
					]
				},
				{
					tag: 'prekey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 2]) },
						{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(6) }
					]
				}
			]
		}
	]
	const { signal, port, events, service } = makeService({ store })
	port.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'R1', type: 'retry' }, content: bundleChildren })
	await settle(20)
	service.dispose()
	lookupGate.release()
	await settle(40)
	assert.equal(signal.injectCalls, 0, 'no bundle injection from a dead service')
	assert.equal(events.retryNotFound.length, 0)
})

// ---- HB-1016 ----------------------------------------------------------------

test('HB-1016: a throwing previous hook does not blind the anti-delete watcher or poll manager', async () => {
	const watcherMessages = {
		onContent: () => {
			throw new Error('host hook boom')
		}
	}
	let deleted = 0
	const watcher = new AntiDeleteWatcher(watcherMessages, () => {
		deleted += 1
	})
	const message = { id: 'M1', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 }
	assert.doesNotThrow(() => watcherMessages.onContent({ message, parsed: { content: { text: 'x' } } }))
	assert.equal(watcher.retained(B_JID, 'M1')?.id, 'M1')
	watcherMessages.onContent({
		message: { ...message, id: 'D1' },
		parsed: { content: { delete: { key: { chat: B_JID, id: 'M1' } } } }
	})
	assert.equal(deleted, 1)
	watcher.stop()

	const pollMessages = {
		onContent: () => {
			throw new Error('host hook boom')
		},
		send: async () => ({ id: 'P1' })
	}
	const polls = new PollManager(pollMessages)
	await polls.createPoll(GROUP, 'pilih', ['a', 'b'], { creatorJid: SELF })
	assert.doesNotThrow(() =>
		pollMessages.onContent({
			message: { id: 'V1', chatId: GROUP, from: B_JID, fromMe: false, content: { text: 'x' }, timestamp: 1 },
			parsed: { content: { pollVote: { pollKey: { chat: GROUP, id: 'P1' }, encPayload: new Uint8Array([1]), encIv: new Uint8Array(12) } } }
		})
	)
	assert.equal(polls.failedVoteCount, 1, 'poll manager still processed the vote')
})

// ---- HB-806 add. 1 ----------------------------------------------------------

test('HB-806 add. 1: malformed plain JID fields are refused structurally', () => {
	const bad = [
		{ targetId: 'M1', targetRemoteJid: 42 },
		{ targetId: 'M1', targetRemoteJid: B_JID, altRemoteJid: { length: 3 } },
		{ targetId: 'M1', targetRemoteJid: B_JID, targetParticipant: 7 },
		{ targetId: 'M1', targetRemoteJid: B_JID, altParticipant: { length: 2 } },
		{ targetId: 'M1', targetRemoteJid: B_JID, fallbackParticipant: 9 },
		{ targetId: 'M1', targetRemoteJid: '' }
	]
	for (const input of bad) {
		assert.throws(() => buildPdoResendKeys(input), hasCode('pdo-resend/invalid-input'), JSON.stringify(input))
	}
	const keys = buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: B_JID, targetParticipant: B_JID, targetFromMe: true, ownJids: [SELF] })
	assert.equal(keys.length, 1)
	assert.equal(typeof keys[0].remoteJid, 'string')
	assert.equal(typeof keys[0].participant, 'string')
})
