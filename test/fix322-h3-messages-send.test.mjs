// Fix batch 3.0.22 group H3 — messages send/ack/history/appstate.
// Items: 12 HB-631 add. 3, 17 HB-974 add. 31, 18 HB-1054,
// 19 HB-918 add. 2, 29 HB-1004 add. 194, 41 HB-1043 add. 5,
// 43 HB-1035 add. 13, 65 HB-1043 add. 6, 66 HB-1044 add. 8,
// 67 HB-858 add. 13. Fully offline: fake ports, a fake-server
// rig for the client ack bound, golden history documents.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED, createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'
import { HistorySyncService, processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 20000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

// ---- item 12: HB-631 addendum 3 (appstate resync mid-patch) ------------------

const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
const appStateKeys = () => ({
	keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
	indexKey: seed('index'),
	valueEncryptionKey: seed('enc'),
	valueMacKey: seed('vmac'),
	snapshotMacKey: seed('smac'),
	patchMacKey: seed('pmac')
})

const patchSpec = {
	collection: 'regular_low',
	index: ['628222@s.whatsapp.net'],
	apiVersion: 3,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true),
	timestampMs: 1700000000000
}

const makePatcher = () => {
	const queries = []
	const resolvers = []
	const port = {
		query: (node) => {
			queries.push(node)
			return new Promise((resolve) => {
				resolvers.push(() => resolve({ tag: 'iq', attrs: { type: 'result' }, content: [] }))
			})
		}
	}
	const patcher = new AppStatePatcher(port, { keys: () => appStateKeys() })
	return { patcher, queries, resolvers }
}

const patchVersionAttr = (node) => node.content[0].content[0].attrs.version

test('HB-631 add. 3: a resync landing mid-patch re-folds the accepted patch instead of losing it', async () => {
	const { patcher, queries, resolvers } = makePatcher()
	const pending = patcher.applyPatch(patchSpec)
	await waitFor(() => queries.length === 1, 'the patch query')
	assert.equal(patchVersionAttr(queries[0]), '0')
	// The host resyncs from a same-generation snapshot (server still at 0).
	patcher.resyncCollection('regular_low', { version: 0, hash: new Uint8Array(128), indexValueMap: new Map() })
	resolvers[0]()
	await pending
	const state = patcher.collectionState('regular_low')
	assert.equal(state.version, 1, 'the accepted fold landed on the resynced state')
	assert.equal(state.indexValueMap.size, 1, 'the mutation is folded, not dropped')

	const second = patcher.applyPatch(patchSpec)
	await waitFor(() => queries.length === 2, 'the second patch query')
	assert.equal(patchVersionAttr(queries[1]), '1', 'the next patch builds on the version the server holds')
	resolvers[1]()
	await second
	assert.equal(patcher.collectionState('regular_low').version, 2)
})

test('HB-631 add. 3: a resync to a different version mid-patch rejects as diverged, never a silent success', async () => {
	const { patcher, queries, resolvers } = makePatcher()
	const pending = patcher.applyPatch(patchSpec)
	await waitFor(() => queries.length === 1, 'the patch query')
	// Batch 3.0.25 amendment (HB-631 add. 10, item 68): a
	// live version PAST the accepted one now counts as the
	// fold landed by fetch, so the divergence shape is a
	// resync AT the accepted version (1) whose index map
	// does not carry this patch's fold — still never a
	// silent success.
	patcher.resyncCollection('regular_low', { version: 1, hash: new Uint8Array(128), indexValueMap: new Map() })
	resolvers[0]()
	await assert.rejects(
		pending,
		(err) => err instanceof KernelError && err.code === 'service/app-state-diverged',
		'the accepted-but-unfoldable patch surfaces the divergence'
	)
	assert.equal(patcher.collectionState('regular_low').version, 1, 'the resynced state stands')
})

test('HB-631 add. 3: dispose mid-patch rejects disposed and resurrects no state', async () => {
	const { patcher, queries, resolvers } = makePatcher()
	const pending = patcher.applyPatch(patchSpec)
	await waitFor(() => queries.length === 1, 'the patch query')
	patcher.dispose()
	resolvers[0]()
	await assert.rejects(pending, (err) => err instanceof KernelError && err.code === 'service/disposed')
	assert.equal(patcher.collectionState('regular_low'), undefined)
})

test('HB-631 add. 3 control: an undisturbed patch still commits at version 1', async () => {
	const { patcher, queries, resolvers } = makePatcher()
	const pending = patcher.applyPatch(patchSpec)
	await waitFor(() => queries.length === 1, 'the patch query')
	resolvers[0]()
	await pending
	assert.equal(patcher.collectionState('regular_low').version, 1)
})

// ---- history rig ---------------------------------------------------------------

const buildMessageKey = ({ remoteJid, fromMe, id }) => {
	const writer = new ProtoWriter().stringField(1, remoteJid)
	if (fromMe !== undefined) {
		writer.boolField(2, fromMe)
	}

	writer.stringField(3, id)
	return writer.finish()
}

const buildConversation = () => {
	const entry = new ProtoWriter().bytesField(
		1,
		new ProtoWriter()
			.bytesField(1, buildMessageKey({ remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' }))
			.bytesField(2, new ProtoWriter().stringField(1, 'hello').finish())
			.finish()
	)
	return new ProtoWriter().stringField(1, '628111@s.whatsapp.net').bytesField(2, entry.finish()).finish()
}

const buildHistorySync = ({ syncType, progress }) => {
	const writer = new ProtoWriter()
	if (syncType !== undefined) {
		writer.varintField(1, syncType)
	}

	writer.bytesField(2, buildConversation())
	if (progress !== undefined) {
		writer.varintField(6, progress)
	}

	return writer.finish()
}

const makeHistoryService = (options = {}) => {
	const bus = new TypedBus()
	const sets = []
	const statuses = []
	bus.on('messaging-history.set', (payload) => sets.push(payload))
	bus.on('messaging-history.status', (payload) => statuses.push(payload))
	const service = new HistorySyncService({ bus, ...options })
	return { service, sets, statuses }
}

const inlineNotification = (docBytes, extra = {}) => ({
	syncType: 3,
	chunkOrder: 1,
	initialHistBootstrapInlinePayload: deflateSync(docBytes),
	...extra
})

// ---- item 17: HB-974 addendum 31 (progress domain) ----------------------------

test('HB-974 add. 31: a document progress past 100 reads as absent, not clamped to complete', () => {
	assert.equal(processHistoryDocument({ syncType: 3, progress: 150, conversations: [] }).progress, undefined)
	assert.equal(processHistoryDocument({ syncType: 3, progress: 999999, conversations: [] }).progress, undefined)
	assert.equal(processHistoryDocument({ syncType: 3, progress: 100, conversations: [] }).progress, 100)
	assert.equal(processHistoryDocument({ syncType: 3, progress: 40, conversations: [] }).progress, 40)
})

test('HB-974 add. 31: a notification progress of 150 emits no progress and no completion', async () => {
	const { service, sets, statuses } = makeHistoryService()
	const doc = buildHistorySync({ syncType: 3 })
	const handled = await service.handleNotification({
		notification: inlineNotification(doc, { progress: 150 }),
		fromMe: true
	})
	assert.equal(handled, true)
	assert.equal(sets.length, 1)
	assert.equal('progress' in sets[0], false, 'the out-of-domain progress is absent from the set')
	assert.equal(statuses.length, 0, 'no explicit completion is fabricated')
	service.dispose()
})

test('HB-974 add. 31 control: a notification progress of 100 still completes explicitly', async () => {
	const { service, sets, statuses } = makeHistoryService()
	const doc = buildHistorySync({ syncType: 3 })
	await service.handleNotification({ notification: inlineNotification(doc, { progress: 100 }), fromMe: true })
	assert.equal(sets[0].progress, 100)
	assert.deepEqual(statuses, [{ syncType: 3, status: 'complete', explicit: true }])
	service.dispose()
})

test('HB-974 add. 31: the wire parse drops a notification progress past 100', () => {
	const build = (progress) => {
		const notification = new ProtoWriter().varintField(6, 3).varintField(9, progress).finish()
		const protocol = new ProtoWriter()
			.bytesField(1, buildMessageKey({ remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'P1' }))
			.varintField(2, 5)
			.bytesField(6, notification)
			.finish()
		return parseMessageProto(new ProtoWriter().bytesField(12, protocol).finish()).content.historySyncNotification
	}

	assert.equal(build(150).progress, undefined)
	assert.equal(build(55).progress, 55)
})

// ---- item 18: HB-1054 (syncType mismatch) --------------------------------------

test('HB-1054: a FULL document under a RECENT notification is refused past the predicate', async () => {
	const { service, sets, statuses } = makeHistoryService()
	const doc = buildHistorySync({ syncType: 2, progress: 100 })
	const handled = await service.handleNotification({ notification: inlineNotification(doc), fromMe: true })
	assert.equal(handled, false, 'the mismatch refuses the chunk')
	assert.equal(sets.length, 0, 'no FULL conversations are emitted')
	assert.equal(statuses.length, 0)
	service.dispose()
})

test('HB-1054: a RECENT document under a predicate-accepted FULL notification is refused too', async () => {
	const { service, sets, statuses } = makeHistoryService({ shouldSyncHistoryMessage: () => true })
	const doc = buildHistorySync({ syncType: 3, progress: 100 })
	const handled = await service.handleNotification({
		notification: inlineNotification(doc, { syncType: 2 }),
		fromMe: true
	})
	assert.equal(handled, false)
	assert.equal(sets.length, 0)
	assert.equal(statuses.length, 0)
	service.dispose()
})

test('HB-1054 control: a matching RECENT pair still processes and emits', async () => {
	const { service, sets } = makeHistoryService()
	const doc = buildHistorySync({ syncType: 3, progress: 40 })
	const handled = await service.handleNotification({ notification: inlineNotification(doc), fromMe: true })
	assert.equal(handled, true)
	assert.equal(sets.length, 1)
	assert.equal(sets[0].syncType, 3)
	assert.equal(sets[0].chats.length, 1)
	service.dispose()
})

test('HB-1054 control: a document stating no sync type keeps the notification verdict', async () => {
	const { service, sets } = makeHistoryService()
	const doc = buildHistorySync({})
	const handled = await service.handleNotification({ notification: inlineNotification(doc), fromMe: true })
	assert.equal(handled, true)
	assert.equal(sets[0].syncType, 3)
	service.dispose()
})

// ---- item 19: HB-918 addendum 2 (second RECENT episode) ------------------------

test('HB-918 add. 2: a second RECENT episode reports its own paused and complete verdicts', async () => {
	const { service, statuses } = makeHistoryService({ pausedTimeoutMs: 30 })
	const chunk = (progress) =>
		service.handleNotification({
			notification: inlineNotification(buildHistorySync({ syncType: 3, progress })),
			fromMe: true
		})

	await chunk(50)
	await tick(80)
	assert.deepEqual(
		statuses.map((s) => s.status),
		['paused'],
		'episode 1 pauses'
	)
	await chunk(100)
	assert.deepEqual(
		statuses.map((s) => s.status),
		['paused', 'complete'],
		'episode 1 completes'
	)
	await chunk(40)
	await tick(80)
	assert.deepEqual(
		statuses.map((s) => s.status),
		['paused', 'complete', 'paused'],
		'episode 2 reports its pause instead of dying against the old latch'
	)
	await chunk(100)
	assert.deepEqual(
		statuses.map((s) => [s.status, s.explicit]),
		[
			['paused', false],
			['complete', true],
			['paused', false],
			['complete', true]
		],
		'episode 2 completes explicitly'
	)
	service.dispose()
})

// ---- item 29: HB-1004 addendum 194 (revoked-proxy tap event) -------------------

test('HB-1004 add. 194: a revoked-proxy tap event is dropped, never thrown into the source', () => {
	let fire
	const source = {
		onReaction: (handler) => {
			fire = handler
			return () => {}
		}
	}
	const handled = []
	const watcher = new ReactionTapWatcher(source, (event) => handled.push(event), { allow: () => true })
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	assert.doesNotThrow(() => fire(proxy), 'the shape probe itself is guarded')
	assert.equal(handled.length, 0)
	assert.equal(watcher.handlerErrorCount, 0)
	assert.doesNotThrow(() => fire([]), 'an array event stays a plain drop')
	assert.equal(handled.length, 0)

	fire({
		key: { chat: '628222@s.whatsapp.net', id: 'M1' },
		emoji: 'x',
		reactor: '628222@s.whatsapp.net',
		timestampMs: Date.now()
	})
	assert.equal(handled.length, 1, 'a readable fresh tap still reaches the handler')
	watcher.stop()
})

// ---- messages harness ------------------------------------------------------------

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const makeHarness = (overrides = {}) => {
	const bus = new TypedBus()
	const rejected = []
	const distFailed = []
	bus.on('messages.send-rejected', (payload) => rejected.push(payload))
	bus.on('messages.distribution-failed', (payload) => distFailed.push(payload))
	const sent = []
	const handlers = new Map()
	const inner = new MemoryMessageStore()
	const store = overrides.store ?? {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...(overrides.signal ?? {})
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, store })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	return { svc, sent, rejected, distFailed, inject, inner }
}

const ackError = (from, id, code = '463') => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code, text: 'unreachable' } }]
})

const ackClean = (from, id) => ({ tag: 'ack', attrs: { class: 'message', id, from, t: '1700000000' } })

const distFramesTo = (h, member) => h.sent.filter((node) => node.tag === 'message' && node.attrs.to === member)

// ---- item 41 facet 1: parked rejection vs unknown-ack flood --------------------

test('HB-1043 add. 5 facet 1: an unknown-ack flood cannot evict a rejection parked mid-commit', async () => {
	const inner = new MemoryMessageStore()
	let releaseUpsert
	let upsertEntered = false
	const gate = new Promise((resolve) => {
		releaseUpsert = resolve
	})
	const store = {
		upsert: async (chatId, message) => {
			upsertEntered = true
			await gate
			return inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const h = makeHarness({ store })
	const sending = h.svc.send(PEER, { text: 'hello' }, { messageId: 'F1A' })
	await waitFor(() => upsertEntered, 'the commit to be in flight')
	h.inject(ackError(PEER, 'F1A'))
	for (let i = 0; i < 1500; i += 1) {
		h.inject(ackError(PEER, `UNKNOWN-${i}`))
	}

	await tick(150)
	releaseUpsert()
	await sending
	await tick(80)
	assert.equal(h.rejected.length, 1, 'the parked rejection surfaces at the commit point')
	assert.equal(h.rejected[0].id, 'F1A')
	assert.equal(h.svc.deadLetters().length, 1)
	h.svc.dispose()
})

// ---- item 41 facet 2: distribution tracking retirement + eviction --------------

test('HB-1043 add. 5 facet 2: a clean ack retires distribution tracking', async () => {
	const h = makeHarness()
	await h.svc.send(GROUP, { text: 'one' }, { messageId: 'DC1', groupMembers: [PEER] })
	const distId = distFramesTo(h, PEER)[0].attrs.id
	h.inject(ackClean(PEER, distId))
	await tick()
	h.inject(ackError(PEER, distId))
	await tick(80)
	assert.equal(h.distFailed.length, 0, 'the retired tracking surfaces nothing')
	await h.svc.send(GROUP, { text: 'two' }, { messageId: 'DC2', groupMembers: [PEER] })
	assert.equal(distFramesTo(h, PEER).length, 1, 'the member stays recorded as supplied')
	h.svc.dispose()
})

test('HB-1043 add. 5 facet 2: clean-acked distributions cannot evict a still-unacked tracking', async () => {
	const h = makeHarness()
	const memberOf = (g, i) => `628${String(g * 256 + i).padStart(6, '0')}@s.whatsapp.net`
	const groupOf = (g) => `12036310${g}@g.us`
	for (let g = 0; g < 6; g += 1) {
		const members = Array.from({ length: 256 }, (_, i) => memberOf(g, i))
		await h.svc.send(groupOf(g), { text: 'x' }, { messageId: `EV${g}`, groupMembers: members })
	}

	const distIdByMember = new Map()
	for (const node of h.sent) {
		if (node.tag === 'message' && node.attrs.to.endsWith('@s.whatsapp.net')) {
			distIdByMember.set(node.attrs.to, node.attrs.id)
		}
	}

	assert.equal(distIdByMember.size, 1536, 'every member was distributed to')
	const survivor = memberOf(0, 0)
	for (const [member, distId] of distIdByMember) {
		if (member !== survivor) {
			h.inject(ackClean(member, distId))
		}
	}

	await tick(200)
	h.inject(ackError(survivor, distIdByMember.get(survivor)))
	await tick(120)
	assert.equal(h.distFailed.length, 1, 'the unacked distribution still surfaces its rejection')
	assert.equal(h.distFailed[0].chatId, groupOf(0))
	assert.equal(h.distFailed[0].member, survivor)
	h.svc.dispose()
})

// ---- item 41 facet 3: surfaced mark vs rejection flood --------------------------

test('HB-1043 add. 5 facet 3: a rejection flood cannot evict the surfaced mark into a double surface', async () => {
	// An uncapped host store: the seed record must survive
	// the flood (the memory store's own chat/message caps
	// would evict it and mask the double surface), so the
	// repeat ack below really reaches the surfaced-mark
	// verdict.
	const records = new Map()
	const store = {
		upsert: (chatId, message) => {
			records.set(`${chatId}\n${message.id}`, message)
		},
		get: (chatId, id) => records.get(`${chatId}\n${id}`),
		getInbound: () => undefined
	}
	const h = makeHarness({ store })
	await h.svc.send(PEER, { text: 'seed' }, { messageId: 'F3-SEED' })
	h.inject(ackError(PEER, 'F3-SEED'))
	await tick()
	assert.equal(h.rejected.filter((event) => event.id === 'F3-SEED').length, 1)

	for (let i = 0; i < 1500; i += 1) {
		const peer = `628${String(300000 + i)}@s.whatsapp.net`
		await h.svc.send(peer, { text: 'x' }, { messageId: `F3-${i}` })
		h.inject(ackError(peer, `F3-${i}`))
		await tick(0)
	}

	await tick(80)
	assert.equal(h.rejected.length, 1501, 'every flooded rejection surfaced once')
	h.inject(ackError(PEER, 'F3-SEED'))
	await tick(80)
	assert.equal(h.rejected.filter((event) => event.id === 'F3-SEED').length, 1, 'the repeated ack records nothing twice')
	assert.equal(h.rejected.length, 1501)
	h.svc.dispose()
})

// ---- item 65: HB-1043 addendum 6 (device-spelling surfaced mark) ----------------

test('HB-1043 add. 6: a bare-spelling repeat ack finds the mark planted by the device ack', async () => {
	const h = makeHarness()
	// Batch 3.0.26 items 164/165: device suffixes name a
	// keyable device (0..255); the old :628005 spelling is
	// refused at the send gate before any ack can land.
	const devicePeer = '628222:5@s.whatsapp.net'
	const sent = await h.svc.send(devicePeer, { text: 'hello' }, { messageId: 'D1' })
	assert.equal(sent.chatId, devicePeer, 'the commit lands under the device form')
	h.inject(ackError(devicePeer, 'D1'))
	await tick()
	assert.equal(h.rejected.length, 1)
	assert.equal(h.svc.deadLetters().length, 1)
	h.inject(ackError(PEER, 'D1'))
	await tick(80)
	assert.equal(h.rejected.length, 1, 'the bare repeat surfaces nothing twice')
	assert.equal(h.svc.deadLetters().length, 1)
	h.svc.dispose()
})

test('HB-1043 add. 6 control: a device-spelling repeat after a bare ack also surfaces once', async () => {
	const h = makeHarness()
	const devicePeer = '628222:5@s.whatsapp.net'
	await h.svc.send(devicePeer, { text: 'hello' }, { messageId: 'D2' })
	h.inject(ackError(PEER, 'D2'))
	await tick()
	assert.equal(h.rejected.length, 1)
	h.inject(ackError(devicePeer, 'D2'))
	await tick(80)
	assert.equal(h.rejected.length, 1)
	assert.equal(h.svc.deadLetters().length, 1)
	h.svc.dispose()
})

// ---- item 66: HB-1044 addendum 8 (raw signal throws) ------------------------------

test('HB-1044 add. 8: a raw peer-encrypt throw retries as a transient SignalError and recovers', async () => {
	let calls = 0
	const h = makeHarness({
		signal: {
			encryptForPeer: async () => {
				calls += 1
				if (calls === 1) {
					throw new Error('host store hiccup')
				}

				return { kind: 'msg', body: new Uint8Array([1]) }
			}
		}
	})
	const sent = await h.svc.send(PEER, { text: 'hello' }, { messageId: 'S1' })
	assert.equal(sent.id, 'S1')
	assert.equal(calls, 2, 'the second attempt succeeds')
	assert.equal(h.svc.deadLetters().length, 0)
	h.svc.dispose()
})

test('HB-1044 add. 8: a persistent raw peer-encrypt throw rejects coded after the retry budget', async () => {
	let calls = 0
	const h = makeHarness({
		signal: {
			encryptForPeer: async () => {
				calls += 1
				throw new Error('host store hiccup')
			}
		}
	})
	await assert.rejects(
		h.svc.send(PEER, { text: 'hello' }, { messageId: 'S2' }),
		(err) => err instanceof KernelError && err.code === 'signal/encrypt-failed',
		'the raw throw leaves send() as a structured SignalError'
	)
	assert.equal(calls, 5, 'the full send retry budget ran')
	assert.equal(h.svc.deadLetters().length, 1)
	assert.equal(h.svc.deadLetters()[0].errorCode, 'signal/encrypt-failed')
	h.svc.dispose()
})

test('HB-1044 add. 8: a raw group-encrypt throw after distribution retries without re-distributing', async () => {
	let groupCalls = 0
	const h = makeHarness({
		signal: {
			encryptForGroup: async () => {
				groupCalls += 1
				if (groupCalls === 1) {
					throw new Error('host store hiccup')
				}

				return new Uint8Array([1])
			}
		}
	})
	const sent = await h.svc.send(GROUP, { text: 'hello' }, { messageId: 'S3', groupMembers: [PEER] })
	assert.equal(sent.id, 'S3')
	assert.equal(groupCalls, 2)
	assert.equal(distFramesTo(h, PEER).length, 1, 'the delivered distribution is not repeated')
	assert.equal(h.svc.deadLetters().length, 0)
	h.svc.dispose()
})

test('HB-1044 add. 8: a raw distribution-encrypt throw retries inside the distribution budget', async () => {
	let peerCalls = 0
	const h = makeHarness({
		signal: {
			encryptForPeer: async () => {
				peerCalls += 1
				if (peerCalls === 1) {
					throw new Error('host store hiccup')
				}

				return { kind: 'msg', body: new Uint8Array([1]) }
			}
		}
	})
	const sent = await h.svc.send(GROUP, { text: 'hello' }, { messageId: 'S4', groupMembers: [PEER] })
	assert.equal(sent.id, 'S4')
	assert.equal(peerCalls, 2)
	assert.equal(distFramesTo(h, PEER).length, 1, 'exactly one distribution frame leaves')
	h.svc.dispose()
})

// ---- item 67: HB-858 addendum 13 (builder target binding) -------------------------

test('HB-858 add. 13: the builder sends to dash groups and interop peers like the service does', async () => {
	const calls = []
	const sender = {
		send: async (jid) => {
			calls.push(jid)
			return { ok: true }
		}
	}
	const builder = () => new ButtonBuilder(sender).setBody('Halo').addReply('Ping', 'ping')
	await builder().send('120363001-1234567890@g.us')
	await builder().send('7-628222@interop')
	await builder().send('120363001@g.us')
	assert.deepEqual(calls, ['120363001-1234567890@g.us', '7-628222@interop', '120363001@g.us'])
})

test('HB-858 add. 13: the builder still refuses non-targets', async () => {
	const sender = {
		send: async () => ({ ok: true })
	}
	const builder = () => new ButtonBuilder(sender).setBody('Halo').addReply('Ping', 'ping')
	for (const target of ['120363001-2-3@g.us', '999@evil.example', 'status@broadcast', `${'1'.repeat(40)}@g.us`, 'abc@s.whatsapp.net']) {
		await assert.rejects(
			builder().send(target),
			(err) => err instanceof KernelError && err.code === 'content/builder-invalid-input',
			`${target} is refused`
		)
	}
})

// ---- item 43: HB-1035 addendum 13 (ack bound cap fallback) ------------------------

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}

	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}

	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}

	return replyIq(node)
}

test('HB-1035 add. 13: stanzas past the ack-bound timer cap keep their deadline', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	try {
		client.session.onNode('message', (node) => {
			if (node.attrs?.id === 'ACKF-DECLINE') {
				return Promise.resolve(ACK_DECLINED)
			}

			return new Promise(() => {})
		})
		const push = async (id) => {
			const deadline = Date.now() + 10000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode({
						tag: 'message',
						attrs: { id, from: '628999@s.whatsapp.net', type: 'text' },
						content: []
					})
					return
				} catch (err) {
					if (Date.now() > deadline) {
						throw err
					}

					await new Promise((resolve) => setTimeout(resolve, 20))
				}
			}
		}
		for (let i = 0; i < 1000; i += 1) {
			await push(`ACKF-${i}`)
		}

		await push('ACKF-DECLINE')
		await push('ACKF-OVERFLOW')
		const ackedIds = () =>
			new Set(rig.receivedNodes.filter((node) => node.tag === 'ack').map((node) => node.attrs?.id))
		await waitFor(() => ackedIds().has('ACKF-OVERFLOW'), 'the over-cap stanza ack at its bound', 25000)
		const acked = ackedIds()
		assert.equal(acked.has('ACKF-0'), true, 'an in-cap stanza acks at the bound')
		assert.equal(acked.has('ACKF-999'), true)
		assert.equal(acked.has('ACKF-OVERFLOW'), true, 'the over-cap stanza keeps its deadline')
		assert.equal(acked.has('ACKF-DECLINE'), false, 'an over-cap decline still declines')
		assert.equal(acked.size, 1001, 'every hanging stanza acked exactly once')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
