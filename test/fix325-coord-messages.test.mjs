// Fix 3.0.25 coordinator regression tests — HB-609 add. 89
// (item 119), HB-698 add. 41 (item 250), HB-1038 add. 7
// (item 251), HB-885 add. 6 (item 252), HB-1043 add. 15/16/17
// (items 253/254/255). Fully offline against fake ports.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { deriveMessageEditKey } from '../dist/esm/services/message-edit.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const MEMBER = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const BOT_SECRET = new Uint8Array(32).fill(7)
const EDIT_SECRET = new Uint8Array(32).fill(5)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 400; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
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
const regBytes = (id) => {
	const out = new Uint8Array(4)
	out[0] = (id >>> 24) & 0xff
	out[1] = (id >>> 16) & 0xff
	out[2] = (id >>> 8) & 0xff
	out[3] = id & 0xff
	return out
}

const makeService = (opts = {}) => {
	const ev = {
		upserts: [],
		updates: [],
		metaAi: [],
		commitFail: [],
		decryptFail: [],
		receiptFail: [],
		retryNotFound: [],
		retryStoreFail: [],
		sendRejected: [],
		distributionFailed: [],
		content: []
	}
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_groupId, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...(opts.signal ?? {})
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		historyCommits: 0,
		noteHistorySyncCommitted() {
			this.historyCommits += 1
		},
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked: opts.sendNodeTracked ?? (async (node) => {
			port.sent.push(node)
		}),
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
	}
	if (opts.port !== undefined) {
		Object.assign(port, opts.port)
	}

	const bus = new TypedBus()
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.update', (event) => ev.updates.push(event))
	bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
	bus.on('messages.commit-failed', (event) => ev.commitFail.push(event))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	bus.on('messages.retry-store-failed', (event) => ev.retryStoreFail.push(event))
	bus.on('messages.send-rejected', (event) => ev.sendRejected.push(event))
	bus.on('messages.distribution-failed', (event) => ev.distributionFailed.push(event))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.onContent = (info) => ev.content.push(info)
	service.start()
	return { port, ev, service, signal, bus, store }
}

const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
const histSyncReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'hist_sync')
const messageFramesTo = (port, to) => port.sent.filter((node) => node.tag === 'message' && node.attrs?.to === to)
const encNode = (attrs, type = 'msg', extra = []) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type }, content: new Uint8Array([9, 9, 9]) }, ...extra]
})
const groupNode = (id) => encNode({ from: GROUP, participant: PEER, id }, 'skmsg')
const ackError = (id, from = PEER, code = '463') => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code, text: 'unreachable' } }]
})
const retryReceipt = (id, from = PEER, extra = []) => ({
	tag: 'receipt',
	attrs: { type: 'retry', from, id },
	content: [{ tag: 'retry', attrs: { count: '1' } }, ...extra]
})
const registrationChild = (id = 4242) => ({ tag: 'registration', attrs: {}, content: regBytes(id) })
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}
// Batch 3.0.25 adjudication (item 252 rework): a complete
// bundle on the receipt, so the injection phase exists.
const bundleChildren = (registrationId = 4242) => [
	registrationChild(registrationId),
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

const historyProtoBytes = () => {
	const notification = new ProtoWriter().varintField(6, 3).varintField(7, 80).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}
const botPayload = (id) =>
	encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: 'bot says hi' }),
		secret: BOT_SECRET,
		iv: new Uint8Array(12).fill(3),
		messageId: id,
		targetJid: SELF
	})
const signalBotNode = (id) =>
	encNode({ from: PEER, id }, 'msg', [{ tag: 'msmsg', attrs: {}, content: botPayload(id) }])

const buildEditProto = (originalId, senderJid, editorJid, chat) => {
	const key = deriveMessageEditKey(EDIT_SECRET, originalId, senderJid, editorJid)
	const iv = new Uint8Array(12).fill(2)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv))
	const ct = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text: 'suntingan sah' }))), cipher.final()])
	const payload = new Uint8Array(Buffer.concat([ct, cipher.getAuthTag()]))
	return buildMessageProto({
		secretEncryptedMessage: {
			targetMessageKey: { chat, id: originalId },
			encPayload: payload,
			encIv: iv,
			secretEncType: 2
		}
	})
}

test('HB-609 add. 89 (item 119): a group replayed redelivery after a commit failure draws the recovery receipt', async () => {
	const inner = new MemoryMessageStore()
	let failuresLeft = 1
	const store = {
		upsert: async (chatId, message) => {
			if (failuresLeft > 0) {
				failuresLeft -= 1
				throw new Error('store io hiccup')
			}

			return inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	let decryptCalls = 0
	const s = makeService({
		store,
		signal: {
			decryptFromGroup: async () => {
				decryptCalls += 1
				if (decryptCalls === 2) {
					throw new SignalError('replayed-message', 'sender-key counter consumed by the uncommitted first delivery')
				}

				return buildMessageProto({ text: 'grup' })
			}
		}
	})
	try {
		const [first] = s.port.inject(groupNode('G119'))
		assert.equal(await first, ACK_DECLINED, 'the uncommitted group stanza declines the ack')
		assert.equal(s.ev.commitFail.length, 1)
		assert.equal(deliveryReceipts(s.port).length, 0)
		assert.equal(s.ev.upserts.length, 0)
		assert.equal(retryReceipts(s.port).length, 0)

		const [second] = s.port.inject(groupNode('G119'))
		await second
		assert.equal(retryReceipts(s.port).length, 1, 'the group replay draws the recovery receipt')
		assert.equal(retryReceipts(s.port)[0].attrs.to, GROUP)
		assert.equal(retryReceipts(s.port)[0].attrs.participant, PEER, 'the receipt names the sender as participant')
		assert.equal(deliveryReceipts(s.port).length, 0)
		assert.equal(s.ev.upserts.length, 0)

		const [third] = s.port.inject(groupNode('G119'))
		assert.equal(await third, undefined, 'the fresh re-encryption commits and acks')
		assert.equal(deliveryReceipts(s.port).length, 1)
		assert.equal(s.ev.upserts.length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-698 add. 41 (item 250): an edit cut by disposal is replayed at discharge before the content hook', async () => {
	const inner = new MemoryMessageStore()
	await inner.upsert(PEER, {
		id: 'ORIG250',
		chatId: PEER,
		from: PEER,
		fromMe: false,
		content: { text: 'asli' },
		timestamp: 1,
		messageSecret: EDIT_SECRET
	})
	const gate = deferred()
	let entered = false
	let gateArmed = true
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: async (chatId, id) => {
			if (gateArmed && id === 'ORIG250') {
				gateArmed = false
				entered = true
				await gate.promise
			}

			return inner.getInbound(chatId, id)
		}
	}
	const s = makeService({
		store,
		signal: { decryptFromPeer: async () => buildEditProto('ORIG250', PEER, PEER, PEER) }
	})
	try {
		const [first] = s.port.inject(encNode({ from: PEER, id: 'EDIT250' }))
		await waitFor(() => entered, 'edit lookup gated')
		s.service.dispose()
		gate.resolve()
		await first
		assert.equal(s.ev.updates.length, 0, 'no edit update leaves the disposed run')
		assert.equal(s.ev.content.length, 0, 'the content hook is owed, not fired')
		assert.equal(s.ev.upserts.length, 1, 'the edit stanza itself committed before the cut')

		s.service.start()
		const [second] = s.port.inject(encNode({ from: PEER, id: 'EDIT250' }))
		await second
		await waitFor(() => s.ev.updates.length === 1, 'owed edit replayed')
		assert.equal(s.ev.updates[0].updates[0].key.id, 'ORIG250')
		assert.equal(s.ev.content.length, 1, 'the hook fires after the replayed edit')
		assert.equal(s.ev.content[0].message.id, 'EDIT250')

		const [third] = s.port.inject(encNode({ from: PEER, id: 'EDIT250' }))
		await third
		await sleep(30)
		assert.equal(s.ev.updates.length, 1, 'the edit publishes exactly once')
		assert.equal(s.ev.content.length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-1038 add. 7 (item 251): a landed bot payload on a history chunk draws hist_sync', async () => {
	let secretAvailable = false
	const s = makeService({
		signal: { decryptFromPeer: async () => historyProtoBytes() },
		serviceOptions: { botMessageSecret: () => (secretAvailable ? BOT_SECRET : undefined) }
	})
	try {
		const [first] = s.port.inject(signalBotNode('HIST251'))
		assert.equal(await first, ACK_DECLINED, 'the pending payload declines the ack')
		assert.equal(s.ev.upserts.length, 1, 'the history chunk committed')
		assert.equal(s.ev.metaAi.length, 0)
		assert.equal(deliveryReceipts(s.port).length, 0, 'the delivery receipt stays withheld')
		assert.equal(histSyncReceipts(s.port).length, 0, 'hist_sync stays withheld with the payload')
		assert.equal(s.port.historyCommits, 0)
		const flagged = await s.store.getInbound(PEER, 'HIST251')
		assert.equal(flagged?.botMsmsgPending, true, 'the pending flag stands')

		secretAvailable = true
		const [second] = s.port.inject(signalBotNode('HIST251'))
		await second
		await waitFor(() => s.ev.metaAi.length === 1, 'payload landed')
		assert.equal(deliveryReceipts(s.port).length, 1, 'the delivery receipt leaves with the payload')
		assert.equal(histSyncReceipts(s.port).length, 1, 'the landed history chunk draws hist_sync')
		assert.equal(histSyncReceipts(s.port)[0].attrs.to, PEER)
		assert.equal(s.port.historyCommits, 1, 'the resync trigger fires')

		const [third] = s.port.inject(signalBotNode('HIST251'))
		await third
		await sleep(30)
		assert.equal(s.ev.metaAi.length, 1)
		assert.equal(histSyncReceipts(s.port).length, 1, 'hist_sync is not re-drawn')
		assert.equal(s.port.historyCommits, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-885 add. 6 (item 252): a healthy retry handler slower than the lock bound completes inside the hop bound', async () => {
	// Batch 3.0.25 adjudication: item 277 bounds the
	// staleness introspection at the lock bound as
	// no-evidence, and the re-encrypt rides the per-chat
	// lock, so the slow phase is the bundle injection —
	// the hop phase no per-await bound covers.
	let bundleDelayMs = 0
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 40 },
		signal: {
			peerSessionInfo: async () => ({ registrationId: 4242, baseKey: 'base-key' }),
			processPeerBundle: async () => {
				if (bundleDelayMs > 0) {
					const delay = bundleDelayMs
					bundleDelayMs = 0
					await sleep(delay)
				}
			}
		}
	})
	try {
		await s.service.send(PEER, { text: 'hello' }, { messageId: 'R252' })
		assert.equal(messageFramesTo(s.port, PEER).length, 1)
		// The bundle-injection phase now takes ~55ms: past
		// the bare 40ms lock bound the old hop used, inside
		// the 120ms hop bound that spans the phases. (Batch
		// 3.0.32: fix1658 bounds the injection itself at 1x,
		// so the 55ms injection expires as an ordinary
		// injection failure — the handler still completes
		// inside the hop window and frames exactly once.)
		bundleDelayMs = 55
		const [settled] = s.port.inject(retryReceipt('R252', PEER, bundleChildren()))
		assert.equal(await settled, undefined, 'the healthy handler completes, no timeout decline')
		assert.equal(s.ev.receiptFail.length, 0, 'no retry-receipt-timeout surfaces')
		assert.equal(messageFramesTo(s.port, PEER).length, 2, 'exactly one re-send frame leaves')
	} finally {
		s.service.dispose()
	}
})

test('HB-885 add. 6 (item 252): an abandoned hop sends nothing and its cap charge is restored', async () => {
	// Batch 3.0.32 integration: the slow phase used to be
	// bundle injection, but fix1658 (HB-1043 addendum 55)
	// now bounds injection at 1x the lock bound, so an
	// injection can no longer outlive the 3x hop window —
	// its expiry is an ordinary injection failure and the
	// handler proceeds to answer. The phase that can still
	// cross the window is the stale-registration reset:
	// resetPeerTracked rides signalCall's 30x bound
	// (HB-981 addendum 4), and a slow-but-legitimate reset
	// abandons the hop exactly as addendum 6 prescribes —
	// decline for redelivery, charge restored at the
	// post-staleness checkpoint, no frame.
	let resetDelayMs = 0
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 40 },
		signal: {
			peerSessionInfo: async () => ({ registrationId: 4242, baseKey: 'base-key' }),
			resetPeer: async () => {
				if (resetDelayMs > 0) {
					const delay = resetDelayMs
					resetDelayMs = 0
					await sleep(delay)
				}
			}
		}
	})
	try {
		await s.service.send(PEER, { text: 'hello' }, { messageId: 'R252B' })
		assert.equal(messageFramesTo(s.port, PEER).length, 1)
		// A bundle-less receipt naming a different
		// registration id proves staleness; the reset it
		// triggers runs 300ms against the 120ms hop window.
		resetDelayMs = 300
		const [first] = s.port.inject(retryReceipt('R252B', PEER, [registrationChild(9999)]))
		assert.equal(await first, ACK_DECLINED, 'the timed-out hop declines for redelivery')
		assert.equal(s.ev.receiptFail.length, 1)
		assert.equal(s.ev.receiptFail[0].code, 'messages/retry-receipt-timeout')
		await sleep(300)
		assert.equal(messageFramesTo(s.port, PEER).length, 1, 'the abandoned frame sends nothing after its phase settles')

		// The redelivery answers from a restored charge: five
		// re-sends fit the cap before retry-limit, not four.
		for (let i = 0; i < 5; i++) {
			const [settled] = s.port.inject(retryReceipt('R252B', PEER, [registrationChild(9999)]))
			await settled
		}

		assert.equal(messageFramesTo(s.port, PEER).length, 6, 'five re-sends after the restored charge')
		assert.equal(s.ev.retryNotFound.filter((event) => event.reason === 'retry-limit').length, 0)
		const [over] = s.port.inject(retryReceipt('R252B', PEER, [registrationChild(9999)]))
		await over
		assert.equal(s.ev.retryNotFound.filter((event) => event.reason === 'retry-limit').length, 1)
		assert.equal(messageFramesTo(s.port, PEER).length, 6)
		assert.equal(s.ev.receiptFail.length, 1, 'only the original timeout surfaced')
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 15 (item 253): an ack verdict landing mid-distribution un-records the member and surfaces once', async () => {
	const gate = deferred()
	let gatedId
	let gateArmed = true
	const s = makeService({
		sendNodeTracked: async (node) => {
			s.port.sent.push(node)
			if (gateArmed && node.tag === 'message' && node.attrs?.to === MEMBER) {
				gateArmed = false
				gatedId = node.attrs.id
				await gate.promise
			}
		}
	})
	try {
		const sendPromise = s.service.send(GROUP, { text: 'satu' }, { messageId: 'G253', groupMembers: [MEMBER] })
		const sendOutcome = sendPromise.then(
			() => 'resolved',
			(err) => err?.code ?? 'rejected'
		)
		await waitFor(() => gatedId !== undefined, 'distribution frame gated')
		// The server's error ack lands while the distribution
		// send is still in flight.
		const [ackSettled] = s.port.inject(ackError(gatedId, MEMBER))
		await ackSettled
		assert.equal(s.ev.distributionFailed.length, 1, 'the ack branch surfaces the verdict')
		assert.equal(s.ev.distributionFailed[0].code, 'messages/server-rejected')
		gate.resolve()
		assert.equal(await sendOutcome, 'messages/distribution-rejected', 'the zero-holder send fails on the verdict')
		assert.equal(s.ev.distributionFailed.length, 1, 'the send path does not surface the verdict a second time')

		// The member was never recorded: the next group send
		// re-supplies them instead of skipping.
		await s.service.send(GROUP, { text: 'dua' }, { messageId: 'G253B', groupMembers: [MEMBER] })
		assert.equal(messageFramesTo(s.port, MEMBER).length, 2, 'a fresh distribution frame leaves')
		assert.equal(s.ev.distributionFailed.length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 16 (item 254): a frame-0 ack rejection behind a failing lookup parks nowhere', async () => {
	const inner = new MemoryMessageStore()
	let failGets = false
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => {
			if (failGets) {
				throw new Error('store read failed')
			}

			return inner.get(chatId, id)
		},
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	try {
		failGets = true
		const [settled] = s.port.inject(ackError('NEVER254'))
		await settled
		failGets = false
		assert.equal(s.ev.sendRejected.length, 0)
		assert.equal(s.service.deadLetters().length, 0)

		await s.service.send(PEER, { text: 'hello' }, { messageId: 'NEVER254' })
		await sleep(30)
		assert.equal(s.ev.sendRejected.length, 0, 'no phantom rejection surfaces at the legitimate commit')
		assert.equal(s.service.deadLetters().length, 0)
		assert.equal(messageFramesTo(s.port, PEER).length, 1)
	} finally {
		s.service.dispose()
	}
})

test('HB-1043 add. 17 (item 255): a higher-frame park survives a commit point below its frame', async () => {
	const inner = new MemoryMessageStore()
	let gateUpsert = false
	let releaseUpsert
	const upsertGate = new Promise((resolve) => {
		releaseUpsert = resolve
	})
	let hideRecord = false
	const store = {
		upsert: async (chatId, message) => {
			if (gateUpsert) {
				await upsertGate
			}

			return inner.upsert(chatId, message)
		},
		// While frame 2's commit is in flight the
		// lookup cannot see a record for the ack, so
		// the handler parks for the commit point.
		get: (chatId, id) => (hideRecord ? undefined : inner.get(chatId, id)),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const s = makeService({ store })
	try {
		await s.service.send(PEER, { text: 'one' }, { messageId: 'F255' })
		// Frame 2 flushes and its commit parks behind
		// the gated upsert: the error ack arriving in
		// that window parks at frame 2 (the
		// commit-in-flight park; a failing lookup
		// surfaces orphaned since HB-1043 addendum 37).
		gateUpsert = true
		hideRecord = true
		const second = s.service.send(PEER, { text: 'one' }, { messageId: 'F255' }).then(
			() => undefined,
			(e) => e
		)
		await waitFor(() => messageFramesTo(s.port, PEER).length === 2, 'frame 2 flushed')
		const [parked] = s.port.inject(ackError('F255', PEER, '463'))
		await parked
		assert.equal(s.ev.sendRejected.length, 0, 'the rejection is parked, not surfaced')
		// Disposal lands inside the commit await: the
		// commit point never consumes the park, and
		// the park survives the restart.
		s.service.dispose()
		gateUpsert = false
		hideRecord = false
		releaseUpsert()
		await second
		s.service.start()
		// Simulate the flush-count eviction reset: the
		// count the next commit reads stands below
		// the parked frame, so that commit point
		// cannot surface it. Every address form's
		// count goes (HB-737 addendum 9: the hosted
		// twin carries one too).
		for (const form of [PEER, '628222@hosted']) {
			s.service['ackFlushCounts'].delete(JSON.stringify([form, 'F255']))
			s.service['ackFlushCountsEvicted'].delete(JSON.stringify([form, 'F255']))
		}

		await s.service.send(PEER, { text: 'one' }, { messageId: 'F255' })
		await sleep(30)
		assert.equal(s.ev.sendRejected.length, 0, 'the frame-2 park survives the frame-1 commit point')
		assert.equal(s.service.deadLetters().length, 0)
		// The next commit reaches frame 2: the park surfaces.
		await s.service.send(PEER, { text: 'one' }, { messageId: 'F255' })
		await sleep(30)
		assert.equal(s.ev.sendRejected.length, 1, 'the parked rejection surfaces once the flush count reaches it')
		assert.equal(s.ev.sendRejected[0].stanzaCode, '463')
		assert.equal(s.service.deadLetters().length, 1)
	} finally {
		gateUpsert = false
		releaseUpsert()
		s.service.dispose()
	}
})
