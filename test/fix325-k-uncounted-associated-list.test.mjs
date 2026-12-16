// fix325-k-uncounted-associated-list.test.mjs — Batch
// 3.0.25 group K, item 243 (HB-1049 addendum 2): the
// UnCountedAssociatedMessageList container (repeated
// messages 1, parentMessage 2, associationType 3) and its
// WithMessageBytes variant, with WebMessageInfo entries
// built through the one shared encoder. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	buildUnCountedAssociatedMessageBytesList,
	buildUnCountedAssociatedMessageList,
	parseUnCountedAssociatedMessageBytesList,
	parseUnCountedAssociatedMessageList,
	uncountedEntryFromContent
} from '../dist/esm/services/message-proto.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

const PARENT = { chat: '628222@s.whatsapp.net', id: 'PARENT1', fromMe: true }
const KEY_A = { chat: '628222@s.whatsapp.net', id: 'CHILD1', fromMe: true }
const KEY_B = { chat: '628222@s.whatsapp.net', id: 'CHILD2', fromMe: true }

test('the container round-trips entries, parent, and type', () => {
	const bytes = buildUnCountedAssociatedMessageList({
		entries: [
			{ ...uncountedEntryFromContent(KEY_A, { text: 'satu' }), messageTimestamp: 1700000000, status: 3 },
			uncountedEntryFromContent(KEY_B, { text: 'dua' })
		],
		parentMessage: PARENT,
		associationType: 'MOTION_PHOTO'
	})
	const parsed = parseUnCountedAssociatedMessageList(bytes)
	assert.equal(parsed.entries.length, 2)
	assert.deepEqual(parsed.entries[0].key, KEY_A)
	assert.equal(parsed.entries[0].messageTimestamp, 1700000000)
	assert.equal(parsed.entries[0].status, 3)
	assert.deepEqual(parsed.entries[1].key, KEY_B)
	assert.deepEqual(parsed.parentMessage, PARENT)
	assert.equal(parsed.associationType, 12)
	// Re-encoding the parsed list reproduces the bytes.
	assert.equal(hex(buildUnCountedAssociatedMessageList(parsed)), hex(bytes))
})

test('golden vector: one text entry, parent, MOTION_PHOTO', () => {
	const bytes = buildUnCountedAssociatedMessageList({
		entries: [uncountedEntryFromContent(KEY_A, { text: 'satu' })],
		parentMessage: PARENT,
		associationType: 12
	})
	// spec/content-catalog.md vector uncounted-associated-basic (HB-1049 addendum 2).
	assert.equal(
		hex(bytes),
		'0a2b0a210a1536323832323240732e77686174736170702e6e657410011a064348494c443112060a047361747512220a1536323832323240732e77686174736170702e6e657410011a07504152454e5431180c'
	)
})

test('the builder refuses malformed lists structured', () => {
	assert.throws(() => buildUnCountedAssociatedMessageList({ entries: [] }), (e) => e.code === 'content/invalid-uncounted-list')
	assert.throws(
		() => buildUnCountedAssociatedMessageList({ entries: [{ key: KEY_A, messageBytes: new Uint8Array([0xff]) }] }),
		(e) => e.code === 'content/invalid-uncounted-list'
	)
	assert.throws(
		() => buildUnCountedAssociatedMessageList({ entries: [{ key: { chat: 'ghost@evil.example', id: 'X' } }] }),
		(e) => e.code === 'content/invalid-message-key'
	)
	assert.throws(
		() => buildUnCountedAssociatedMessageList({ entries: [{ key: KEY_A, messageTimestamp: -1 }] }),
		(e) => e.code === 'content/invalid-uncounted-list'
	)
	assert.throws(
		() => buildUnCountedAssociatedMessageList({ entries: [{ key: KEY_A }], associationType: 'NOPE' }),
		(e) => e.code === 'content/invalid-association'
	)
})

test('parse drops unsound entries and answers undefined for garbage', () => {
	assert.equal(parseUnCountedAssociatedMessageList(new Uint8Array([0xff, 0xff])), undefined)
	assert.equal(parseUnCountedAssociatedMessageList(new Uint8Array(0)), undefined)
	const bytes = buildUnCountedAssociatedMessageList({ entries: [{ key: KEY_A }] })
	const parsed = parseUnCountedAssociatedMessageList(bytes)
	assert.equal(parsed.entries.length, 1)
	assert.equal(parsed.entries[0].messageBytes, undefined)
})

test('the WithMessageBytes variant round-trips its bytes list', () => {
	const entryA = uncountedEntryFromContent(KEY_A, { text: 'satu' })
	const entryB = uncountedEntryFromContent(KEY_B, { text: 'dua' })
	const bytes = buildUnCountedAssociatedMessageBytesList({
		messageBytesList: [entryA.messageBytes, entryB.messageBytes],
		parentMessage: PARENT,
		associationType: 12
	})
	const parsed = parseUnCountedAssociatedMessageBytesList(bytes)
	assert.equal(parsed.messageBytesList.length, 2)
	assert.equal(hex(parsed.messageBytesList[0]), hex(entryA.messageBytes))
	assert.deepEqual(parsed.parentMessage, PARENT)
	assert.equal(parsed.associationType, 12)
	assert.equal(hex(buildUnCountedAssociatedMessageBytesList(parsed)), hex(bytes))
})

test('the bytes variant refuses malformed message bytes', () => {
	assert.throws(
		() => buildUnCountedAssociatedMessageBytesList({ messageBytesList: [new Uint8Array([0xff])] }),
		(e) => e.code === 'content/invalid-uncounted-list'
	)
	assert.throws(() => buildUnCountedAssociatedMessageBytesList({ messageBytesList: [] }), (e) => e.code === 'content/invalid-uncounted-list')
})
