// Fix batch 3.0.2 FASE C — D-1481-H: history-sync on-demand request.
// Recorded names only: the parent type name, the member name, the
// request field name and its six field names are recorded; the member
// value, field numbers and wire types are NOT. So the local surface
// validates a descriptor fully, and the byte-encoding step refuses by
// name instead of inventing bytes.
// Imports the module directly by relative dist path — the barrel
// wiring is the coordinator's job, not this worker's.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	HISTORY_SYNC_ON_DEMAND_FIELDS,
	HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT,
	HISTORY_SYNC_ON_DEMAND_MEMBER_NAME,
	HISTORY_SYNC_ON_DEMAND_REGISTRY,
	HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME,
	HISTORY_SYNC_ON_DEMAND_TYPE_NAME,
	HISTORY_SYNC_RECORDED_FIELDS,
	HISTORY_SYNC_RECORDED_MESSAGE_TYPES,
	assertHistorySyncWireShapeKnown,
	buildHistorySyncOnDemandRequest,
	encodeHistorySyncOnDemandRequest
} from '../dist/esm/services/history-sync.js'

const validInput = () => ({
	chatJid: '628111@s.whatsapp.net',
	onDemandMsgCount: 10,
	accountLid: '123456789@lid',
	oldestMsgId: 'MSGID-1',
	oldestMsgTimestampMs: 1700000000000,
	oldestMsgFromMe: true
})

const isInvalidOnDemand = (field) => (error) => error.code === 'content/invalid-history-sync-on-demand-request' && error.context.field === field

// ---- (a) valid descriptor -------------------------------------------------

test('D-1481-H on-demand: a valid descriptor carries the recorded names and validated values', () => {
	assert.equal(HISTORY_SYNC_ON_DEMAND_TYPE_NAME, 'PeerDataOperationRequestType')
	assert.equal(HISTORY_SYNC_ON_DEMAND_MEMBER_NAME, 'HISTORY_SYNC_ON_DEMAND')
	assert.equal(HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME, 'historySyncOnDemandRequest')
	assert.deepEqual([...HISTORY_SYNC_ON_DEMAND_FIELDS], ['chatJid', 'onDemandMsgCount', 'accountLid', 'oldestMsgId', 'oldestMsgTimestampMs', 'oldestMsgFromMe'])

	assert.equal(HISTORY_SYNC_ON_DEMAND_REGISTRY.typeName, 'PeerDataOperationRequestType')
	assert.equal(HISTORY_SYNC_ON_DEMAND_REGISTRY.memberName, 'HISTORY_SYNC_ON_DEMAND')
	assert.equal(HISTORY_SYNC_ON_DEMAND_REGISTRY.requestFieldName, 'historySyncOnDemandRequest')
	assert.deepEqual([...HISTORY_SYNC_ON_DEMAND_REGISTRY.fields], [...HISTORY_SYNC_ON_DEMAND_FIELDS])
	assert.ok(Object.isFrozen(HISTORY_SYNC_ON_DEMAND_REGISTRY))
	assert.ok(Object.isFrozen(HISTORY_SYNC_ON_DEMAND_FIELDS))

	const descriptor = buildHistorySyncOnDemandRequest(validInput())
	assert.equal(descriptor.typeName, 'PeerDataOperationRequestType')
	assert.equal(descriptor.memberName, 'HISTORY_SYNC_ON_DEMAND')
	assert.equal(descriptor.requestFieldName, 'historySyncOnDemandRequest')
	assert.deepEqual([...descriptor.fields], ['chatJid', 'onDemandMsgCount', 'accountLid', 'oldestMsgId', 'oldestMsgTimestampMs', 'oldestMsgFromMe'])
	assert.equal(descriptor.chatJid, '628111@s.whatsapp.net')
	assert.equal(descriptor.onDemandMsgCount, 10)
	assert.equal(descriptor.accountLid, '123456789@lid')
	assert.equal(descriptor.oldestMsgId, 'MSGID-1')
	assert.equal(descriptor.oldestMsgTimestampMs, 1700000000000)
	assert.equal(descriptor.oldestMsgFromMe, true)
	assert.ok(Object.isFrozen(descriptor))
})

test('D-1481-H on-demand: boundary values are accepted', () => {
	const descriptor = buildHistorySyncOnDemandRequest({ ...validInput(), chatJid: '120363@g.us', onDemandMsgCount: HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT, oldestMsgTimestampMs: 0, oldestMsgFromMe: false })
	assert.equal(descriptor.onDemandMsgCount, HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT)
	assert.equal(descriptor.oldestMsgTimestampMs, 0)
	assert.equal(descriptor.oldestMsgFromMe, false)
})

// ---- (b) malformed shapes rejected per field -------------------------------

test('D-1481-H on-demand: malformed chatJid is rejected structured', () => {
	for (const chatJid of ['', 'not-a-jid', '@s.whatsapp.net', '628111@', 'a b@s.whatsapp.net', 'a@@s.whatsapp.net', 123, null, undefined]) {
		assert.throws(() => buildHistorySyncOnDemandRequest({ ...validInput(), chatJid }), isInvalidOnDemand('chatJid'), `chatJid=${String(chatJid)}`)
	}
})

test('D-1481-H on-demand: malformed onDemandMsgCount is rejected structured', () => {
	for (const onDemandMsgCount of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT + 1, Number.MAX_SAFE_INTEGER, '10', null, undefined]) {
		assert.throws(() => buildHistorySyncOnDemandRequest({ ...validInput(), onDemandMsgCount }), isInvalidOnDemand('onDemandMsgCount'), `onDemandMsgCount=${String(onDemandMsgCount)}`)
	}
})

test('D-1481-H on-demand: malformed accountLid is rejected structured', () => {
	for (const accountLid of ['', '123456789', '123456789@s.whatsapp.net', '@lid', 'a b@lid', 42, null, undefined]) {
		assert.throws(() => buildHistorySyncOnDemandRequest({ ...validInput(), accountLid }), isInvalidOnDemand('accountLid'), `accountLid=${String(accountLid)}`)
	}
})

test('D-1481-H on-demand: malformed oldestMsgId is rejected structured', () => {
	for (const oldestMsgId of ['', '   ', 99, null, undefined]) {
		assert.throws(() => buildHistorySyncOnDemandRequest({ ...validInput(), oldestMsgId }), isInvalidOnDemand('oldestMsgId'), `oldestMsgId=${String(oldestMsgId)}`)
	}
})

test('D-1481-H on-demand: malformed oldestMsgTimestampMs is rejected structured', () => {
	for (const oldestMsgTimestampMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1700000000000', null, undefined]) {
		assert.throws(() => buildHistorySyncOnDemandRequest({ ...validInput(), oldestMsgTimestampMs }), isInvalidOnDemand('oldestMsgTimestampMs'), `oldestMsgTimestampMs=${String(oldestMsgTimestampMs)}`)
	}
})

test('D-1481-H on-demand: malformed oldestMsgFromMe is rejected structured', () => {
	for (const oldestMsgFromMe of ['true', 1, 0, null, undefined]) {
		assert.throws(() => buildHistorySyncOnDemandRequest({ ...validInput(), oldestMsgFromMe }), isInvalidOnDemand('oldestMsgFromMe'), `oldestMsgFromMe=${String(oldestMsgFromMe)}`)
	}
})

test('D-1481-H on-demand: a non-object input is rejected structured', () => {
	for (const input of [null, undefined, 'x', 7, []]) {
		assert.throws(() => buildHistorySyncOnDemandRequest(input), isInvalidOnDemand('request'), `input=${String(input)}`)
	}
})

// ---- (c) encode always refuses with the exact wire-unrecorded code ---------

test('D-1481-H on-demand: encode always throws content/history-sync-on-demand-wire-unrecorded', () => {
	const descriptor = buildHistorySyncOnDemandRequest(validInput())
	assert.throws(
		() => encodeHistorySyncOnDemandRequest(descriptor),
		(error) => error.code === 'content/history-sync-on-demand-wire-unrecorded' && error.context.recordedName === 'historySyncOnDemandRequest' && error.context.memberName === 'HISTORY_SYNC_ON_DEMAND'
	)
})

// ---- (d) pre-existing behaviour unchanged ----------------------------------

test('D-1481-H: the pre-existing recorded registry and deferred guard are unchanged', () => {
	assert.deepEqual([...HISTORY_SYNC_RECORDED_MESSAGE_TYPES], ['RecoverableHistoryConversation'])
	assert.deepEqual(
		[...HISTORY_SYNC_RECORDED_FIELDS],
		[
			'historyChatId',
			'groupHistoryToggleMode',
			'omittedConversationsProvided',
			'supportOmittedConversationIndex',
			'knownEpoch',
			'mutationNames',
			'refreshSupported',
			'isCtwaMessageReceived',
			'webviewInteraction',
			'transcript'
		]
	)
	for (const name of [...HISTORY_SYNC_RECORDED_MESSAGE_TYPES, ...HISTORY_SYNC_RECORDED_FIELDS]) {
		assert.throws(() => assertHistorySyncWireShapeKnown(name), (error) => error.code === 'content/history-sync-wire-shape-deferred' && error.context.recordedName === name)
	}
})
