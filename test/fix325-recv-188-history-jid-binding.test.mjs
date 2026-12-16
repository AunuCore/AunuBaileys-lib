// Fix 3.0.25 regression tests — HB-1018 addendum 101:
// history LID↔PN bindings accepted any digit string in
// either domain (a 40-digit "LID", a group address in
// pnJid) and emitted conflicting one-to-many mappings
// for the host to pick between. Bindings now require
// the capped digit domain (at most 32 significant
// digits, optional device segment), mappings are
// one-to-one with first binding winning, and chat
// address fields surface only inside their own domain.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { decodeHistorySync } from '../dist/esm/services/history-proto.js'

const PN_A = '628222@s.whatsapp.net'
const PN_B = '628333@s.whatsapp.net'
const LID = '123456@lid'

const conversation = (id, { pnJid, lidJid, accountLid } = {}) => {
	const writer = new ProtoWriter().stringField(1, id)
	if (pnJid !== undefined) {
		writer.stringField(39, pnJid)
	}

	if (lidJid !== undefined) {
		writer.stringField(42, lidJid)
	}

	if (accountLid !== undefined) {
		writer.stringField(49, accountLid)
	}

	return writer.finish()
}

const process = (conversations) => {
	const writer = new ProtoWriter().varintField(1, 0)
	for (const entry of conversations) {
		writer.bytesField(2, entry)
	}

	return processHistoryDocument(decodeHistorySync(writer.finish()))
}

test('HB-1018 add. 101: a conflicting second binding for one LID is refused, first wins', () => {
	const out = process([conversation(PN_A, { pnJid: PN_A, lidJid: LID }), conversation(PN_B, { pnJid: PN_B, lidJid: LID })])
	assert.deepEqual(out.lidPnMappings, [{ lid: LID, pn: PN_A }])
})

test('HB-1018 add. 101: an over-cap digit LID forms no mapping and does not surface on the chat', () => {
	const ghostLid = `${'9'.repeat(40)}@lid`
	const out = process([conversation(PN_A, { pnJid: PN_A, lidJid: ghostLid })])
	assert.deepEqual(out.lidPnMappings, [])
	assert.equal(out.chats[0].lidJid, undefined)
	assert.equal(out.chats[0].pnJid, PN_A)
})

test('HB-1018 add. 101: a group address in pnJid does not surface as a phone-number binding', () => {
	const out = process([conversation(PN_A, { pnJid: '120363001@g.us', lidJid: LID })])
	assert.equal(out.chats[0].pnJid, undefined)
	assert.deepEqual(out.lidPnMappings, [])
})

test('HB-1018 add. 101 control: a sound binding still maps and surfaces', () => {
	const out = process([conversation(PN_A, { pnJid: PN_A, lidJid: LID, accountLid: LID })])
	assert.deepEqual(out.lidPnMappings, [{ lid: LID, pn: PN_A }])
	assert.equal(out.chats[0].lidJid, LID)
	assert.equal(out.chats[0].accountLid, LID)
})
