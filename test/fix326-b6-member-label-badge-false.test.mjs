// Fix 3.0.26 regression tests, cluster B6-content item 68
// (HB-1052 addendum 1): showAdminBadge is an optional bool
// with presence — an explicit false (hide the badge) was
// dropped on encode or read back as absent, so the stated
// value never round-tripped. Field 3 now carries the
// explicit false on both the protocol arm and the
// ContextInfo facet.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'

test('HB-1052 add.1: an explicit showAdminBadge false round-trips on the protocol arm', () => {
	const bytes = buildMessageProto({ memberLabel: { label: 'VIP', showAdminBadge: false } })
	assert.ok(
		Buffer.from(bytes).includes(Buffer.from([0x18, 0x00])),
		'field 3 is written with the explicit zero, not omitted'
	)
	assert.deepEqual(parseMessageProto(bytes).content, { memberLabel: { label: 'VIP', showAdminBadge: false } })
})

test('HB-1052 add.1: absence and true stay distinct from false', () => {
	assert.deepEqual(parseMessageProto(buildMessageProto({ memberLabel: { label: 'VIP' } })).content, {
		memberLabel: { label: 'VIP' }
	})
	assert.deepEqual(parseMessageProto(buildMessageProto({ memberLabel: { label: 'VIP', showAdminBadge: true } })).content, {
		memberLabel: { label: 'VIP', showAdminBadge: true }
	})
})

test('HB-1052 add.1: the ContextInfo member-label facet carries the explicit false', () => {
	const parsed = parseMessageProto(
		buildMessageProto({ extendedText: { text: 'hi', memberLabel: { label: 'VIP', labelTimestamp: 7, showAdminBadge: false } } })
	)
	assert.deepEqual(parsed.content.extendedText.memberLabel, { label: 'VIP', labelTimestamp: 7, showAdminBadge: false })
})

test('HB-1052 add.1: a non-boolean showAdminBadge is refused structurally', () => {
	assert.throws(
		() => buildMessageProto({ memberLabel: { label: 'VIP', showAdminBadge: 'no' } }),
		(error) => error.code.startsWith('content/')
	)
})
