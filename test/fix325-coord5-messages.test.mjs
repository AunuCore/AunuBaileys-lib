// fix325-coord5-messages.test.mjs — batch 3.0.25 COORD5
// items 327 (HB-885 add. 8), 328 (HB-1057 add. 5), 329
// (HB-698 add. 42). Trials fail without the fixes;
// controls pin the healthy paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_DEVICE = '628222:3@s.whatsapp.net'

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 300; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const deferred = () => {
	let resolve
	const promise = new Promise((res) => {
		resolve = res
	})
	return { promise, resolve }
}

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

const makePort = (signal) => ({
	signal,
	identity: new IdentityMap(),
	sent: [],
	handlers: new Map(),
	sendNode(node) {
		this.sent.push(node)
	},
	sendNodeTracked: async (node) => {
		port.sent.push(node)
	},
	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
	},
	creds: () => ({ me: { id: SELF } }),
	inject(node) {
		const results = []
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			results.push(handler(node))
		}

		return results
	}
})
let port

const baseSignal = (overrides = {}) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => goodBundle(),
	identityKeyPair: async () => ({ publicKey: pub(12) }),
	registrationId: async () => 4242,
	peerSessionInfo: async () => undefined,
	...overrides
})

// ---- item 327: abandoned retry-hop reset ---------------------------------------------------------

test('item 327: the next send waits for an abandoned hop reset to settle before encrypting', async () => {
	const gate = deferred()
	const order = []
	let sessionAlive = true
	const signal = baseSignal({
		encryptForPeer: async () => {
			order.push('encrypt')
			if (!sessionAlive) {
				throw new SignalError('no-session', 'no session')
			}

			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		resetPeer: async () => {
			order.push('reset-start')
			await gate.promise
			sessionAlive = false
			order.push('reset-done')
		},
		peerSessionInfo: async () => ({ registrationId: 111, baseKey: 'base-a' })
	})
	port = makePort(signal)
	const bus = new TypedBus()
	const ev = { receiptFail: [] }
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 60 })
	service.start()

	await service.send(PEER, { text: 'hello' }, { messageId: 'M327' })
	// A bundle-less retry receipt whose registration (222)
	// disagrees with the stored session (111) starts the
	// stale-registration reset; the reset blocks past the
	// hop bound (3 x 60ms), so the hop is abandoned with
	// the reset still in flight.
	const [hopResult] = port.inject({
		tag: 'receipt',
		attrs: { type: 'retry', from: PEER, id: 'M327' },
		content: [
			{ tag: 'retry', attrs: { count: '1' } },
			{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 0, 222]) }
		]
	})
	assert.equal(await hopResult, ACK_DECLINED, 'the wedged hop declines at its bound')
	await waitFor(() => order.includes('reset-start'), 'reset started')
	assert.ok(!order.includes('reset-done'), 'the reset is still in flight after abandonment')

	// The next send must not encrypt under the session the
	// in-flight reset is about to replace.
	const sendAttempt = service.send(PEER, { text: 'next' }, { messageId: 'M327B' }).then(
		() => 'sent',
		(err) => err?.code ?? 'raw'
	)
	await settle(50)
	assert.ok(!order.includes('encrypt', order.indexOf('reset-start')), 'no encrypt departs while the reset is in flight')

	gate.resolve()
	const outcome = await sendAttempt
	assert.equal(outcome, 'messages/no-session', 'the send encrypts against the post-reset state and fails honestly')
	assert.ok(order.indexOf('reset-done') < order.lastIndexOf('encrypt'), 'the reset settled before the encrypt ran')
	service.dispose()
})

test('item 327 control: without a reset in flight the send encrypts immediately', async () => {
	const signal = baseSignal()
	port = makePort(signal)
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 30 })
	service.start()
	await service.send(PEER, { text: 'hello' }, { messageId: 'M327C' })
	assert.ok(port.sent.length >= 1)
	service.dispose()
})

// ---- item 328: device-sent echo alias --------------------------------------------------------------

const deviceSentProto = (destinationJid, inner) =>
	new ProtoWriter().bytesField(31, new ProtoWriter().stringField(1, destinationJid).bytesField(2, inner).finish()).finish()

const echoRig = () => {
	const signal = baseSignal({
		decryptFromPeer: async () => deviceSentProto(PEER_DEVICE, buildMessageProto({ text: 'sent from my phone' }))
	})
	port = makePort(signal)
	const bus = new TypedBus()
	const ev = { upsert: [] }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore(), lockTimeoutMs: 50 })
	service.start()
	return { service, ev }
}

const echoNode = (attrs) => ({
	tag: 'message',
	attrs: { from: SELF, id: 'E328', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
})

test('item 328: a recipient-less echo to a device-form destination commits to the primary chat', async () => {
	const s = echoRig()
	s.port ??= port
	port.inject(echoNode({}))
	await waitFor(() => s.ev.upsert.length === 1, 'echo commits')
	assert.equal(s.ev.upsert[0].chatId, PEER, 'the echo commits to the primary chat, not the device form')
	assert.equal(s.ev.upsert[0].fromMe, true)

	// The same echo redelivered WITH a recipient attribute
	// (the primary form) is the same message: no second
	// upsert may leave.
	port.inject(echoNode({ recipient: PEER }))
	await settle(120)
	assert.equal(s.ev.upsert.length, 1, 'the recipient-form redelivery dedups against the device-form commit')
	s.service.dispose()
})

test('item 328 control: an echo with a recipient commits to the recipient chat', async () => {
	const s = echoRig()
	port.inject(echoNode({ recipient: PEER }))
	await waitFor(() => s.ev.upsert.length === 1, 'echo commits')
	assert.equal(s.ev.upsert[0].chatId, PEER)
	s.service.dispose()
})

// ---- item 329: delete/reaction across dispose -------------------------------------------------------

const keyBytes = ({ chat, fromMe, id, participant }) => {
	const writer = new ProtoWriter().stringField(1, chat)
	if (fromMe !== undefined) {
		writer.boolField(2, fromMe)
	}

	writer.stringField(3, id)
	if (participant !== undefined) {
		writer.stringField(4, participant)
	}

	return writer.finish()
}
const reactionProto = (key) =>
	new ProtoWriter().bytesField(46, new ProtoWriter().bytesField(1, keyBytes(key)).stringField(2, '👍').finish()).finish()
const deleteProto = (key) => new ProtoWriter().bytesField(12, new ProtoWriter().bytesField(1, keyBytes(key)).varintField(2, 0).finish()).finish()

const peerNode = (id, marker) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([marker]) }]
})

const deleteRig = (store) => {
	const plaintexts = new Map([
		[1, buildMessageProto({ text: 'target' })],
		[2, deleteProto({ chat: SELF, fromMe: true, id: 'T1' })],
		[3, reactionProto({ chat: SELF, fromMe: true, id: 'T1' })]
	])
	const signal = baseSignal({
		decryptFromPeer: async (peerId, kind, body) => plaintexts.get(body[0]) ?? buildMessageProto({ text: 'x' })
	})
	port = makePort(signal)
	const bus = new TypedBus()
	const ev = { upsert: [], deletes: [], reactions: [] }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.delete', (event) => ev.deletes.push(event))
	bus.on('messages.reaction', (event) => ev.reactions.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store, lockTimeoutMs: 40 })
	service.start()
	return { service, ev, bus }
}

test('item 329: a delete cut by dispose at the announce boundary is owed, not lost', async () => {
	const s = deleteRig(new MemoryMessageStore())
	// Our own outbound target the peer deletes (sender
	// perspective: chat=us, fromMe=true names our message).
	port.inject(peerNode('T1', 1))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'T1'), 'target commits')
	// Dispose synchronously from the delete's own upsert:
	// the announce boundary is exactly where the delete
	// effect would cross into the dead generation.
	const disposeOnDeleteUpsert = (event) => {
		if (event.message.id === 'D329') {
			s.service.dispose()
		}
	}
	s.bus.on('messages.upsert', disposeOnDeleteUpsert)
	port.inject(peerNode('D329', 2))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'D329'), 'delete commits')
	await settle(80)
	assert.equal(s.ev.deletes.length, 0, 'no delete emit crosses the dispose boundary')

	s.service.start()
	port.inject(peerNode('D329', 2))
	await waitFor(() => s.ev.deletes.length === 1, 'the owed delete discharges on redelivery')
	await settle(60)
	assert.equal(s.ev.deletes.length, 1, 'the delete surfaces exactly once')
	s.service.dispose()
})

test('item 329: a reaction cut by dispose at the announce boundary is owed, not emitted dead', async () => {
	const s = deleteRig(new MemoryMessageStore())
	port.inject(peerNode('T1', 1))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'T1'), 'target commits')
	const disposeOnReactionUpsert = (event) => {
		if (event.message.id === 'R329') {
			s.service.dispose()
		}
	}
	s.bus.on('messages.upsert', disposeOnReactionUpsert)
	port.inject(peerNode('R329', 3))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'R329'), 'reaction commits')
	await settle(80)
	assert.equal(s.ev.reactions.length, 0, 'no reaction emit crosses the dispose boundary')

	s.service.start()
	port.inject(peerNode('R329', 3))
	await waitFor(() => s.ev.reactions.length === 1, 'the owed reaction discharges on redelivery')
	s.service.dispose()
})

test('item 329: a delete whose commit lands late past the commit timeout still surfaces', async () => {
	const inner = new MemoryMessageStore()
	const gate = deferred()
	let holdDelete = true
	const store = {
		upsert: async (chatId, message) => {
			if (holdDelete && message.id === 'D329L') {
				await gate.promise
			}

			return inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = deleteRig(store)
	port.inject(peerNode('T1', 1))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'T1'), 'target commits')
	const [first] = port.inject(peerNode('D329L', 2))
	assert.equal(await first, ACK_DECLINED, 'the timed-out commit declines the ack')
	// The write lands late, after the timeout verdict.
	holdDelete = false
	gate.resolve()
	await settle(60)
	assert.equal(s.ev.deletes.length, 0, 'nothing announced yet')

	port.inject(peerNode('D329L', 2))
	await waitFor(() => s.ev.deletes.length === 1, 'the late-landed delete surfaces on redelivery')
	assert.ok(s.ev.upsert.some((message) => message.id === 'D329L'), 'the announce fires with the delete')
	s.service.dispose()
})

test('item 329 control: a delete with no dispose emits once on first delivery', async () => {
	const s = deleteRig(new MemoryMessageStore())
	port.inject(peerNode('T1', 1))
	await waitFor(() => s.ev.upsert.some((message) => message.id === 'T1'), 'target commits')
	port.inject(peerNode('D329C', 2))
	await waitFor(() => s.ev.deletes.length === 1, 'delete emits')
	port.inject(peerNode('D329C', 2))
	await settle(80)
	assert.equal(s.ev.deletes.length, 1, 'the redelivery dedups')
	s.service.dispose()
})
