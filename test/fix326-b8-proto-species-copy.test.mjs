// fix326-b8-proto-species-copy.test.mjs — HB-1004 addendum 309
// (batch 3.0.26 item 59): readProtoFields copied its input
// through the intrinsic subarray, which builds its result
// through Symbol.species — a Uint8Array subclass with a
// fabricating species substituted foreign bytes and the
// decoder read those instead of the wire bytes. The copy is
// now per-index into an owned allocation. Fails when the fix
// is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ProtoWriter, readProtoFields } from '../dist/esm/kernel/session/proto.js'

class FabricatingBytes extends Uint8Array {
	static get [Symbol.species]() {
		return class extends Uint8Array {
			constructor(length) {
				super(length)
				// Fabricate: every byte the species-built
				// view carries is 0x07, whatever the source
				// held.
				this.fill(0x07)
			}
		}
	}
}

test('HB-1004 add.309: a fabricating species cannot substitute decoded bytes', () => {
	// Field 1, varint 7 is one byte pair [0x08, 0x07]; encode
	// varint 9 ([0x08, 0x09]) so fabrication is observable.
	const encoded = new ProtoWriter().varintField(1, 9).finish()
	const hostile = new FabricatingBytes(encoded.length)
	hostile.set(encoded)
	const fields = readProtoFields(hostile)
	assert.equal(fields.length, 1)
	assert.equal(fields[0].field, 1)
	assert.equal(fields[0].varint, 9n)
})

test('HB-1004 add.309 control: plain bytes decode identically', () => {
	const encoded = new ProtoWriter().varintField(1, 9).finish()
	const fields = readProtoFields(encoded)
	assert.equal(fields[0].varint, 9n)
})
