// Fix batch 3.0.13 Batch J — history-sync receive pipeline.
// Golden HistorySync documents are built with the kernel ProtoWriter
// and zlib-deflated, then driven through the pipeline's inline path,
// its download path (fake downloader), its status tracker (injected
// short pause timeout) and its gates. Imports the modules directly by
// relative dist path — the barrel wiring is the coordinator's job.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import {
	HISTORY_SYNC_PAUSED_TIMEOUT_MS,
	PROCESSABLE_HISTORY_TYPES,
	HistorySyncService,
	processHistoryDocument
} from '../dist/esm/services/history-pipeline.js'
import { decodeHistorySync } from '../dist/esm/services/history-proto.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const textEncoder = new TextEncoder()
const bytes = (s) => textEncoder.encode(s)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- golden builders --------------------------------------------------------

const buildMessageKey = ({ remoteJid, fromMe, id, participant }) => {
	const writer = new ProtoWriter().stringField(1, remoteJid)
	if (fromMe !== undefined) {
		writer.boolField(2, fromMe)
	}

	writer.stringField(3, id)
	if (participant !== undefined) {
		writer.stringField(4, participant)
	}

	return writer.finish()
}

const buildWebMessageInfo = ({ key, text, timestamp, status, participant, pushName, messageSecret }) => {
	const writer = new ProtoWriter().bytesField(1, buildMessageKey(key))
	if (text !== undefined) {
		writer.bytesField(2, new ProtoWriter().stringField(1, text).finish())
	}

	if (timestamp !== undefined) {
		writer.varintField(3, timestamp)
	}

	if (status !== undefined) {
		writer.varintField(4, status)
	}

	if (participant !== undefined) {
		writer.stringField(5, participant)
	}

	if (pushName !== undefined) {
		writer.stringField(19, pushName)
	}

	if (messageSecret !== undefined) {
		writer.bytesField(49, messageSecret)
	}

	return writer.finish()
}

const buildConversation = ({ id, messages = [], name, conversationTimestamp, pnJid, lidJid, unreadCount }) => {
	const writer = new ProtoWriter().stringField(1, id)
	for (const message of messages) {
		const entry = new ProtoWriter()
		if (message.web !== undefined) {
			entry.bytesField(1, message.web)
		}

		if (message.order !== undefined) {
			entry.varintField(2, message.order)
		}

		writer.bytesField(2, entry.finish())
	}

	if (unreadCount !== undefined) {
		writer.varintField(6, unreadCount)
	}

	if (conversationTimestamp !== undefined) {
		writer.varintField(12, conversationTimestamp)
	}

	if (name !== undefined) {
		writer.stringField(13, name)
	}

	if (pnJid !== undefined) {
		writer.stringField(39, pnJid)
	}

	if (lidJid !== undefined) {
		writer.stringField(42, lidJid)
	}

	return writer.finish()
}

const buildHistorySync = ({ syncType, conversations = [], pushnames = [], mappings = [], chunkOrder, progress }) => {
	const writer = new ProtoWriter()
	if (syncType !== undefined) {
		writer.varintField(1, syncType)
	}

	for (const conversation of conversations) {
		writer.bytesField(2, conversation)
	}

	if (chunkOrder !== undefined) {
		writer.varintField(5, chunkOrder)
	}

	if (progress !== undefined) {
		writer.varintField(6, progress)
	}

	for (const pushname of pushnames) {
		const entry = new ProtoWriter().stringField(1, pushname.id)
		if (pushname.pushname !== undefined) {
			entry.stringField(2, pushname.pushname)
		}

		writer.bytesField(7, entry.finish())
	}

	for (const mapping of mappings) {
		writer.bytesField(15, new ProtoWriter().stringField(1, mapping.pnJid).stringField(2, mapping.lidJid).finish())
	}

	return writer.finish()
}

const goldenConversation = () =>
	buildConversation({
		id: '628111@s.whatsapp.net',
		name: 'Alice',
		conversationTimestamp: 1700000100,
		unreadCount: 2,
		pnJid: '628111@s.whatsapp.net',
		lidJid: '111222@lid',
		messages: [
			{
				order: 1,
				web: buildWebMessageInfo({
					key: { remoteJid: '628111@s.whatsapp.net', fromMe: false, id: 'M1' },
					text: 'first',
					timestamp: 1700000000,
					status: 4,
					pushName: 'Alice'
				})
			},
			{
				order: 2,
				web: buildWebMessageInfo({
					key: { remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'M2' },
					text: 'second',
					timestamp: 1700000060,
					messageSecret: new Uint8Array(32).fill(7)
				})
			}
		]
	})

const goldenRecentDoc = (progress) =>
	buildHistorySync({
		syncType: 3,
		progress,
		chunkOrder: 1,
		conversations: [goldenConversation()],
		mappings: [{ pnJid: '628111@s.whatsapp.net', lidJid: '111222@lid' }]
	})

const makeService = (options = {}) => {
	const bus = new TypedBus()
	const sets = []
	const statuses = []
	bus.on('messaging-history.set', (payload) => sets.push(payload))
	bus.on('messaging-history.status', (payload) => statuses.push(payload))
	const service = new HistorySyncService({ bus, ...options })
	return { bus, sets, statuses, service }
}

const inlineNotification = (docBytes, extra = {}) => ({
	syncType: 3,
	chunkOrder: 1,
	initialHistBootstrapInlinePayload: deflateSync(docBytes),
	...extra
})

// ---- proto decode -------------------------------------------------------------

test('J history-proto: the golden HistorySync decodes conversations, messages, secret and mappings', () => {
	const doc = decodeHistorySync(goldenRecentDoc(40))
	assert.equal(doc.syncType, 3)
	assert.equal(doc.progress, 40)
	assert.equal(doc.chunkOrder, 1)
	assert.equal(doc.conversations.length, 1)
	const conversation = doc.conversations[0]
	assert.equal(conversation.id, '628111@s.whatsapp.net')
	assert.equal(conversation.name, 'Alice')
	assert.equal(conversation.unreadCount, 2)
	assert.equal(conversation.messages.length, 2)
	const second = conversation.messages[1].message
	assert.equal(second.key.id, 'M2')
	assert.equal(second.key.fromMe, true)
	assert.deepEqual(second.message.content, { text: 'second' })
	assert.equal(second.messageSecret.length, 32)
	assert.equal(second.messageSecret[0], 7)
	assert.deepEqual(doc.phoneNumberToLidMappings, [{ pnJid: '628111@s.whatsapp.net', lidJid: '111222@lid' }])
})

test('J history-proto: a non-bytes payload is refused with a structured error', () => {
	assert.throws(() => decodeHistorySync('nope'), (error) => error.code === 'content/invalid-history-sync')
})

// ---- protocol type 5 parse -----------------------------------------------------

test('J message-proto: protocol type 5 parses into historySyncNotification content', () => {
	const notification = new ProtoWriter()
		.bytesField(1, new Uint8Array(32).fill(1))
		.varintField(2, 1234)
		.bytesField(3, new Uint8Array(32).fill(2))
		.stringField(5, '/mms/md-app-state/abc')
		.varintField(6, 3)
		.varintField(7, 2)
		.varintField(9, 55)
		.stringField(12, 'session-1')
		.finish()
	const protocol = new ProtoWriter()
		.bytesField(1, buildMessageKey({ remoteJid: '628111@s.whatsapp.net', fromMe: true, id: 'P1' }))
		.varintField(2, 5)
		.bytesField(6, notification)
		.finish()
	const parsed = parseMessageProto(new ProtoWriter().bytesField(12, protocol).finish())
	const content = parsed.content.historySyncNotification
	assert.ok(content !== undefined)
	assert.equal(content.syncType, 3)
	assert.equal(content.chunkOrder, 2)
	assert.equal(content.progress, 55)
	assert.equal(content.fileLength, 1234)
	assert.equal(content.directPath, '/mms/md-app-state/abc')
	assert.equal(content.peerDataRequestSessionId, 'session-1')
	assert.equal(content.mediaKey.length, 32)
	assert.equal(content.mediaKey[0], 2)
})

test('J message-proto: the historySyncNotification kind has no encoder (parse-only)', async () => {
	const { buildMessageProto } = await import('../dist/esm/services/message-proto.js')
	assert.throws(
		() => buildMessageProto({ historySyncNotification: { syncType: 3 } }),
		(error) => error.code === 'content/unknown-shape'
	)
})

// ---- processing semantics -------------------------------------------------------

test('J process: conversations become chats (last message only), contacts, messages and mappings', () => {
	const processed = processHistoryDocument(decodeHistorySync(goldenRecentDoc(40)))
	assert.equal(processed.syncType, 3)
	assert.equal(processed.chats.length, 1)
	assert.equal(processed.chats[0].id, '628111@s.whatsapp.net')
	assert.equal(processed.chats[0].messages.length, 1)
	assert.equal(processed.chats[0].messages[0].key.id, 'M2')
	assert.equal(processed.messages.length, 2)
	assert.equal(processed.messages[0].key.id, 'M1')
	assert.equal(processed.contacts.length, 1)
	assert.equal(processed.contacts[0].name, 'Alice')
	assert.deepEqual(processed.lidPnMappings, [{ lid: '111222@lid', pn: '628111@s.whatsapp.net' }])
})

test('J process: PUSH_NAME syncs become contacts with notify', () => {
	const doc = decodeHistorySync(
		buildHistorySync({ syncType: 4, pushnames: [{ id: '628222@s.whatsapp.net', pushname: 'Bob' }] })
	)
	const processed = processHistoryDocument(doc)
	assert.deepEqual(processed.contacts, [{ id: '628222@s.whatsapp.net', notify: 'Bob' }])
	assert.equal(processed.chats.length, 0)
})

// ---- inline path ------------------------------------------------------------------

test('J pipeline inline: a deflated inline payload is processed and emitted with routing metadata', async () => {
	const { service, sets } = makeService()
	const ok = await service.handleNotification({
		notification: inlineNotification(goldenRecentDoc(40), { peerDataRequestSessionId: 'sess-9' }),
		fromMe: true
	})
	assert.equal(ok, true)
	assert.equal(sets.length, 1)
	assert.equal(sets[0].isLatest, true)
	assert.equal(sets[0].syncType, 3)
	assert.equal(sets[0].progress, 40)
	assert.equal(sets[0].chunkOrder, 1)
	assert.equal(sets[0].peerDataRequestSessionId, 'sess-9')
	assert.equal(sets[0].messages.length, 2)
	service.dispose()
})

test('J pipeline inline: the second chunk of an instance is not isLatest', async () => {
	const { service, sets } = makeService()
	await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(40)), fromMe: true })
	await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(60)), fromMe: true })
	assert.equal(sets[0].isLatest, true)
	assert.equal(sets[1].isLatest, false)
	service.dispose()
})

// ---- download path ------------------------------------------------------------------

test('J pipeline download: without an inline payload the downloader is used with the md-msg-hist media type', async () => {
	const requests = []
	const downloader = {
		async downloadMedia(request) {
			requests.push(request)
			return deflateSync(goldenRecentDoc(80))
		}
	}
	const { service, sets } = makeService({ downloader })
	const ok = await service.handleNotification({
		notification: {
			syncType: 3,
			directPath: '/mms/md-app-state/xyz',
			mediaKey: new Uint8Array(32).fill(3),
			fileSha256: new Uint8Array(32).fill(4),
			fileEncSha256: new Uint8Array(32).fill(5)
		},
		fromMe: true
	})
	assert.equal(ok, true)
	assert.equal(requests.length, 1)
	assert.equal(requests[0].mediaType, 'md-msg-hist')
	assert.equal(requests[0].directPath, '/mms/md-app-state/xyz')
	assert.equal(requests[0].mediaKey[0], 3)
	assert.equal(sets.length, 1)
	assert.equal(sets[0].progress, 80)
	service.dispose()
})

test('J pipeline download: no inline payload and no downloader is a structured failure', async () => {
	const { service } = makeService()
	await assert.rejects(
		service.handleNotification({ notification: { syncType: 3, directPath: '/mms/md-app-state/x' }, fromMe: true }),
		(error) => error.code === 'service/history-sync-download-unavailable'
	)
	service.dispose()
})

// ---- status tracker -------------------------------------------------------------------

test('J tracker: INITIAL_BOOTSTRAP completes explicitly exactly once', async () => {
	const { service, statuses } = makeService()
	const doc = buildHistorySync({ syncType: 0, conversations: [goldenConversation()] })
	await service.handleNotification({ notification: inlineNotification(doc, { syncType: 0 }), fromMe: true })
	await service.handleNotification({ notification: inlineNotification(doc, { syncType: 0 }), fromMe: true })
	assert.deepEqual(statuses, [{ syncType: 0, status: 'complete', explicit: true }])
	service.dispose()
})

test('J tracker: RECENT at progress 100 completes explicitly exactly once', async () => {
	const { service, statuses } = makeService({ pausedTimeoutMs: 40 })
	await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(100)), fromMe: true })
	await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(100)), fromMe: true })
	await sleep(70)
	assert.deepEqual(statuses, [{ syncType: 3, status: 'complete', explicit: true }])
	service.dispose()
})

test('J tracker: a RECENT chunk without completion pauses after the injected timeout, once', async () => {
	const { service, statuses } = makeService({ pausedTimeoutMs: 40 })
	await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(40)), fromMe: true })
	assert.deepEqual(statuses, [])
	await sleep(70)
	assert.deepEqual(statuses, [{ syncType: 3, status: 'paused', explicit: false }])
	await sleep(70)
	assert.equal(statuses.length, 1)
	service.dispose()
})

test('J tracker: dispose clears the pause timer (no paused verdict after disposal)', async () => {
	const { service, statuses } = makeService({ pausedTimeoutMs: 40 })
	await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(40)), fromMe: true })
	service.dispose()
	await sleep(70)
	assert.deepEqual(statuses, [])
})

// ---- gates ------------------------------------------------------------------------------

test('J gates: a notification that is not fromMe is refused', async () => {
	const { service, sets } = makeService()
	const ok = await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(40)), fromMe: false })
	assert.equal(ok, false)
	assert.equal(sets.length, 0)
	service.dispose()
})

test('J gates: a non-processable sync type is refused', async () => {
	const { service, sets } = makeService()
	assert.deepEqual([...PROCESSABLE_HISTORY_TYPES], [0, 4, 3, 2, 6, 5, 1])
	const doc = buildHistorySync({ syncType: 9, conversations: [goldenConversation()] })
	const ok = await service.handleNotification({ notification: inlineNotification(doc, { syncType: 9 }), fromMe: true })
	assert.equal(ok, false)
	assert.equal(sets.length, 0)
	service.dispose()
})

test('J gates: the default predicate refuses FULL history', async () => {
	const { service, sets } = makeService()
	const doc = buildHistorySync({ syncType: 2, conversations: [goldenConversation()] })
	const ok = await service.handleNotification({ notification: inlineNotification(doc, { syncType: 2 }), fromMe: true })
	assert.equal(ok, false)
	assert.equal(sets.length, 0)
	service.dispose()
})

test('J gates: an overriding predicate can admit FULL history', async () => {
	const { service, sets } = makeService({ shouldSyncHistoryMessage: () => true })
	const doc = buildHistorySync({ syncType: 2, conversations: [goldenConversation()] })
	const ok = await service.handleNotification({ notification: inlineNotification(doc, { syncType: 2 }), fromMe: true })
	assert.equal(ok, true)
	assert.equal(sets.length, 1)
	assert.equal(sets[0].syncType, 2)
	service.dispose()
})

test('J gates: a refusing predicate blocks an otherwise processable type', async () => {
	const { service, sets } = makeService({ shouldSyncHistoryMessage: () => false })
	const ok = await service.handleNotification({ notification: inlineNotification(goldenRecentDoc(40)), fromMe: true })
	assert.equal(ok, false)
	assert.equal(sets.length, 0)
	service.dispose()
})

test('J constants: the recorded pause timeout is 120000 ms', () => {
	assert.equal(HISTORY_SYNC_PAUSED_TIMEOUT_MS, 120_000)
})
