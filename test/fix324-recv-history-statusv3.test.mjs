// Fix 3.0.24 regression tests — HB-1060:
// statusV3Messages were decoded in full by the history
// proto layer and then dropped by the pipeline — no
// channel in the messaging-history.set payload carried
// them, so historical status posts vanished without a
// trace (the INITIAL_STATUS_V3 sync exists to deliver
// exactly these). They now surface through the same
// messages list and dedupe namespace as conversation
// messages. Fully offline.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { HistorySyncService, processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { decodeHistorySync } from '../dist/esm/services/history-proto.js'

const PEER = '628222@s.whatsapp.net'
const STATUS_CHAT = 'status@broadcast'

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

const buildWebMessageInfo = ({ key, text, participant }) => {
	const writer = new ProtoWriter().bytesField(1, buildMessageKey(key))
	if (text !== undefined) {
		writer.bytesField(2, new ProtoWriter().stringField(1, text).finish())
	}

	if (participant !== undefined) {
		writer.stringField(5, participant)
	}

	return writer.finish()
}

const statusMessage = (id, text) =>
	buildWebMessageInfo({
		key: { remoteJid: STATUS_CHAT, fromMe: false, id, participant: PEER },
		text,
		participant: PEER
	})

const buildHistorySync = ({ syncType, conversations = [], statusV3Messages = [] }) => {
	const writer = new ProtoWriter()
	if (syncType !== undefined) {
		writer.varintField(1, syncType)
	}

	for (const conversation of conversations) {
		writer.bytesField(2, conversation)
	}

	for (const status of statusV3Messages) {
		writer.bytesField(3, status)
	}

	return writer.finish()
}

const buildConversation = (id, messages) => {
	const writer = new ProtoWriter().stringField(1, id)
	for (const web of messages) {
		writer.bytesField(2, new ProtoWriter().bytesField(1, web).finish())
	}

	return writer.finish()
}

test('HB-1060: an INITIAL_STATUS_V3 chunk surfaces its status posts as messages', async () => {
	const bus = new TypedBus()
	const sets = []
	bus.on('messaging-history.set', (payload) => sets.push(payload))
	const service = new HistorySyncService({ bus })
	try {
		const doc = buildHistorySync({ syncType: 1, statusV3Messages: [statusMessage('S1', 'morning status')] })
		const ok = await service.handleNotification({
			notification: { syncType: 1, initialHistBootstrapInlinePayload: deflateSync(doc) },
			fromMe: true
		})
		assert.equal(ok, true)
		assert.equal(sets.length, 1)
		assert.equal(sets[0].messages.length, 1, 'the status post surfaces')
		assert.equal(sets[0].messages[0].key.id, 'S1')
		assert.equal(sets[0].messages[0].key.remoteJid, STATUS_CHAT)
		assert.equal(sets[0].messages[0].message.content.text, 'morning status')
	} finally {
		service.dispose()
	}
})

test('HB-1060: status messages in a RECENT chunk surface beside conversation messages', () => {
	const conversation = buildConversation(PEER, [
		buildWebMessageInfo({ key: { remoteJid: PEER, fromMe: false, id: 'C1' }, text: 'chat text' })
	])
	const doc = buildHistorySync({
		syncType: 3,
		conversations: [conversation],
		statusV3Messages: [statusMessage('S2', 'evening status')]
	})
	const processed = processHistoryDocument(decodeHistorySync(doc))
	assert.deepEqual(
		processed.messages.map((message) => message.key.id),
		['C1', 'S2']
	)
	assert.equal(processed.chats.length, 1)
})

test('HB-1060: a message carried by both a conversation and statusV3 surfaces once', () => {
	const shared = buildWebMessageInfo({
		key: { remoteJid: STATUS_CHAT, fromMe: false, id: 'S3', participant: PEER },
		text: 'shared post',
		participant: PEER
	})
	const conversation = buildConversation(STATUS_CHAT, [shared])
	const doc = buildHistorySync({ syncType: 3, conversations: [conversation], statusV3Messages: [shared] })
	const processed = processHistoryDocument(decodeHistorySync(doc))
	assert.equal(processed.messages.filter((message) => message.key.id === 'S3').length, 1, 'the shared dedupe namespace holds')
})

test('HB-1060: a document without statusV3Messages is unchanged (control)', () => {
	const conversation = buildConversation(PEER, [
		buildWebMessageInfo({ key: { remoteJid: PEER, fromMe: false, id: 'C9' }, text: 'plain' })
	])
	const processed = processHistoryDocument(decodeHistorySync(buildHistorySync({ syncType: 3, conversations: [conversation] })))
	assert.deepEqual(
		processed.messages.map((message) => message.key.id),
		['C9']
	)
})
