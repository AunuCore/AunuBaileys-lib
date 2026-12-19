// fix313-h-features.test.mjs — Batch H regression tests (3.0.13):
// - HB-946: poll creation arriving on the V1 (49), V2 (60), V5 (111)
//   and V6 (119) outer fields parses as pollCreation, exactly like
//   the generated V3 form (field 64); relay of any of them rebuilds
//   the canonical V3 bytes (generate<->relay is one function).
// - HB-977: the user-status view receipt carries the recorded shape
//   (class 'status', exact author participant, NO addressing_mode);
//   the reaction plan enforces the recorded single-domain audience
//   and the own-status skip.
// - HB-978: buildExternalAdReplyContext returns the recorded
//   { contextInfo: { externalAdReply: {...} } } object, carrying only
//   supplied fields, and refuses an empty options object.
// - D-2387-A: withGroupStatus/groupStatusOf carry the group status
//   mark at the object level, and the byte builder refuses a marked
//   value by name (its context field number is recorded nowhere).

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter, readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { groupStatusOf, withGroupStatus } from '../dist/esm/services/content.js'
import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildStatusReactionPlan, buildStatusViewReceiptNode, makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- HB-946 -------------------------------------------------------------------

test('HB-946: poll creation parses on V1/V2/V3/V5/V6 outer fields with one inner layout', () => {
	const content = { pollCreation: { name: 'Lunch?', options: ['Yes', 'No'], encKey: new Uint8Array(32).fill(0x42) } }
	const v3Bytes = buildMessageProto(content)
	const v3Fields = readProtoFields(v3Bytes)
	assert.equal(v3Fields.length, 1)
	assert.equal(v3Fields[0].field, 64)
	const inner = v3Fields[0].bytes
	const expected = parseMessageProto(v3Bytes).content
	assert.deepEqual(expected, content)
	for (const field of [49, 60, 111, 119]) {
		const wrapped = new ProtoWriter().bytesField(field, inner).finish()
		assert.deepEqual(parseMessageProto(wrapped).content, expected, `outer field ${field} must parse as the same pollCreation`)
		// Relay parity: rebuilding any parsed variant yields the V3 bytes.
		assert.deepEqual(buildMessageProto(parseMessageProto(wrapped).content), v3Bytes, `outer field ${field} must relay as V3`)
	}
})

// ---- HB-977 -------------------------------------------------------------------

class FakePort {
	constructor() {
		this.sent = []
	}

	sendNode(node) {
		this.sent.push(node)
	}
}

test('HB-977: viewStatus sends the recorded status receipt with no addressing_mode', async () => {
	const port = new FakePort()
	const interactor = makeUserStatusInteractor(port)
	// HB-676 addendum 95 (G46): viewStatus is async — it
	// resolves the node once the sendNode handoff is known
	// good instead of discarding the handoff result.
	const node = await interactor.viewStatus({ id: 'STATUS1', author: '628111@s.whatsapp.net', timestampSeconds: 1700000000 })
	assert.deepEqual(node, {
		tag: 'receipt',
		attrs: { id: 'STATUS1', to: 'status@broadcast', participant: '628111@s.whatsapp.net', type: 'read', t: '1700000000', class: 'status' }
	})
	assert.equal('addressing_mode' in node.attrs, false)
	assert.deepEqual(port.sent, [node])
})

test('HB-977: buildStatusViewReceiptNode refuses a view of one\'s own status', () => {
	assert.throws(
		() => buildStatusViewReceiptNode({ id: 'STATUS1', author: '628111@s.whatsapp.net', own: '628111@s.whatsapp.net' }),
		hasCode('status-interactions/own-status')
	)
})

test('HB-977: reactToStatus builds a single-domain plan keyed to the author exact form', () => {
	const plan = buildStatusReactionPlan({ id: 'STATUS1', author: '628111@s.whatsapp.net', own: '628222@s.whatsapp.net', reaction: '❤️' })
	assert.deepEqual(plan.statusJidList, ['628111@s.whatsapp.net', '628222@s.whatsapp.net'])
	assert.equal(plan.participant, '628111@s.whatsapp.net')
	assert.deepEqual(plan.content, {
		reaction: { key: { chat: 'status@broadcast', id: 'STATUS1', participant: '628111@s.whatsapp.net' }, text: '❤️' }
	})
	const lidPlan = buildStatusReactionPlan({ id: 'STATUS2', author: '111222@lid', own: '333444@lid', reaction: '👍' })
	assert.deepEqual(lidPlan.statusJidList, ['111222@lid', '333444@lid'])
})

test('HB-977: reactToStatus refuses a mixed-domain audience and one\'s own status', () => {
	assert.throws(
		() => buildStatusReactionPlan({ id: 'STATUS1', author: '628111@s.whatsapp.net', own: '333444@lid', reaction: '❤️' }),
		hasCode('status-interactions/mixed-domain')
	)
	assert.throws(
		() => buildStatusReactionPlan({ id: 'STATUS1', author: '628111@s.whatsapp.net', own: '628111@s.whatsapp.net', reaction: '❤️' }),
		hasCode('status-interactions/own-status')
	)
})

// ---- HB-978 -------------------------------------------------------------------

test('HB-978: buildExternalAdReplyContext returns the recorded context object with only supplied fields', () => {
	const built = buildExternalAdReplyContext({ title: 'Judul', sourceUrl: 'https://example.test/ad', mediaType: 1, renderLargerThumbnail: true, showAdAttribution: true })
	assert.deepEqual(built, {
		contextInfo: { externalAdReply: { title: 'Judul', sourceUrl: 'https://example.test/ad', mediaType: 1, renderLargerThumbnail: true, showAdAttribution: true } }
	})
})

test('HB-978: buildExternalAdReplyContext refuses empty and wrong-typed options', () => {
	assert.throws(() => buildExternalAdReplyContext({}), hasCode('content/invalid-external-ad-reply'))
	assert.throws(() => buildExternalAdReplyContext({ title: 'Judul', mediaType: 1.5 }), hasCode('content/invalid-external-ad-reply'))
	assert.throws(() => buildExternalAdReplyContext({ title: 42 }), hasCode('content/invalid-external-ad-reply'))
})

// ---- D-2387-A -----------------------------------------------------------------

test('D-2387-A: withGroupStatus marks content at the object level without mutating the original', () => {
	const original = { extendedText: { text: 'halo grup' } }
	assert.equal(groupStatusOf(original), false)
	const marked = withGroupStatus(original)
	assert.equal(groupStatusOf(marked), true)
	assert.deepEqual(marked, { extendedText: { text: 'halo grup', groupStatus: true } })
	assert.equal(groupStatusOf(original), false)
})

test('D-2387-A: the byte builder encodes a group-status-marked value (field 66/103 recorded, HB-795 addendum 87)', () => {
	// The PARTIAL refusal this test once pinned is closed:
	// the recorded wire encodes instead of refusing.
	assert.ok(buildMessageProto({ extendedText: { text: 'halo grup', groupStatus: true } }).length > 0)
	assert.throws(() => buildMessageProto({ extendedText: { text: 'halo grup', groupStatus: 'yes' } }), hasCode('content/invalid-group-status'))
	// Unmarked content still builds normally.
	assert.ok(buildMessageProto({ extendedText: { text: 'halo grup' } }).length > 0)
})
