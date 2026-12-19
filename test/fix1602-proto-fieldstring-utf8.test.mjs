// fix1602-proto-fieldstring-utf8.test.mjs — batch 3.0.32 item 34
// HB-513 addendum 3: fieldString decoded with the default
// lossy TextDecoder, so invalid UTF-8 in a wire string field
// (pushName 0xff 0xfe) became replacement characters and the
// payload was accepted instead of refused as malformed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter, decodeClientPayload, encodeClientPayload } from '../dist/esm/kernel/session/proto.js'

const hasCode = (code) => (err) => err && err.code === code

test('HB-513 add. 3: invalid UTF-8 in a wire string field refuses structured', () => {
	const payload = new ProtoWriter().bytesField(7, new Uint8Array([0xff, 0xfe])).finish()
	assert.throws(() => decodeClientPayload(payload), hasCode('session/bad-client-payload'))

	const truncated = new ProtoWriter().bytesField(7, new Uint8Array([0x61, 0xc3])).finish()
	assert.throws(() => decodeClientPayload(truncated), hasCode('session/bad-client-payload'))
})

test('HB-513 add. 3: valid UTF-8 strings still round-trip', () => {
	const decoded = decodeClientPayload(encodeClientPayload({ pushName: 'Rig Üser ✓' }))
	assert.equal(decoded.pushName, 'Rig Üser ✓')
})
