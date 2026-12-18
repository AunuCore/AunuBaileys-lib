// fix1297 (HB-982 addendum 168): the PDO response
// payload was copied with no size cap — a multi-
// megabyte "response" allocated an unbounded duplicate
// for a payload no message proto could ever carry.
// Bytes past the tree's own message proto cap now
// refuse as decode-failed before the copy.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_MESSAGE_PROTO_BYTES } from '../dist/esm/services/message-proto.js'
import { classifyPdoResponse } from '../dist/esm/services/pdo-resend.js'

const SELF = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const pending = () => new Map([['r1', { remoteJid: PEER, id: 'X9', fromMe: false, participant: PEER }]])
const classify = (payloadBytes) => classifyPdoResponse({ responseFrom: SELF, ownJids: [SELF], requestId: 'r1', pending: pending(), payloadBytes })

test('fix1297: pdo response payload past the proto cap is refused before the copy', () => {
	const big = classify(new Uint8Array(3_000_000))
	assert.equal(big.kind, 'unrecoverable')
	assert.equal(big.reason, 'decode-failed')

	const over = classify(new Uint8Array(MAX_MESSAGE_PROTO_BYTES + 1))
	assert.equal(over.kind, 'unrecoverable')
	assert.equal(over.reason, 'decode-failed')
})

test('fix1297: payloads at and under the cap still classify (control)', () => {
	assert.equal(classify(new Uint8Array([1, 2, 3])).kind, 'accepted')
	const atCap = classify(new Uint8Array(MAX_MESSAGE_PROTO_BYTES))
	assert.equal(atCap.kind, 'accepted')
	assert.equal(atCap.payloadBytes.byteLength, MAX_MESSAGE_PROTO_BYTES)
	assert.equal(classify(new Uint8Array(0)).reason, 'empty-response')
})
