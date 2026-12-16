// L1 codec tests: hand-computed golden vectors (from spec/wire-codec.md)
// plus round-trips and decoder guards.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'

// Hand-derived from the encoding rules, independent of the implementation:
// - frame = flag byte 0, then list start, tag, attrs, content
// - 'a' and 'zz' are not dictionary/nibble/hex/JID strings -> raw BINARY_8
// - 's.whatsapp.net' is single-token index 3
// - digit strings pack as nibbles (odd length -> pad nibble 15, length | 0x80)
const GOLDEN = [
	{
		name: 'bare tag, no attrs, no content',
		node: { tag: 'a', attrs: {} },
		bytes: [0, 248, 1, 252, 1, 97]
	},
	{
		name: 'JID pair attr value (nibble user + token server)',
		node: { tag: 'a', attrs: { zz: '628123@s.whatsapp.net' } },
		bytes: [0, 248, 3, 252, 1, 97, 252, 2, 122, 122, 250, 255, 3, 98, 129, 35, 3]
	},
	{
		name: 'AD JID attr value (device + LID domain type)',
		node: { tag: 'a', attrs: { zz: '628999:2@lid' } },
		bytes: [0, 248, 3, 252, 1, 97, 252, 2, 122, 122, 247, 1, 2, 255, 3, 98, 137, 153]
	},
	{
		name: 'binary content',
		node: { tag: 'a', attrs: {}, content: new Uint8Array([1, 2, 3]) },
		bytes: [0, 248, 2, 252, 1, 97, 252, 3, 1, 2, 3]
	}
]

for (const vector of GOLDEN) {
	test(`golden vector: ${vector.name}`, () => {
		const encoded = encodeNode(vector.node)
		assert.deepEqual([...encoded], vector.bytes)
		const decoded = decodeNode(new Uint8Array(vector.bytes))
		assert.equal(decoded.tag, vector.node.tag)
		assert.deepEqual(decoded.attrs, vector.node.attrs)
		if (vector.node.content instanceof Uint8Array) {
			assert.deepEqual(decoded.content, vector.node.content)
		}
	})
}

test('long string content uses BINARY_20 and round-trips as bytes', () => {
	const long = 'x'.repeat(300)
	const encoded = encodeNode({ tag: 'a', attrs: {}, content: long })
	// flag, list(2), tag raw(3), then BINARY_20 tag 253 + 3 length bytes (300 = 0x00012C)
	assert.deepEqual([...encoded.subarray(0, 9)], [0, 248, 2, 252, 1, 97, 253, 0, 1])
	assert.equal(encoded.length, 9 + 1 + 300)
	const decoded = decodeNode(encoded)
	assert.ok(decoded.content instanceof Uint8Array)
	assert.equal(Buffer.from(decoded.content).toString(), long)
})

const ROUND_TRIPS = [
	{ tag: 'message', attrs: { id: 'ABC123', type: 'text' }, content: [{ tag: 'body', attrs: {} }] },
	{ tag: 'iq', attrs: { to: '628123@s.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] },
	{ tag: 'presence', attrs: { from: '628999:2@lid', type: 'available' } },
	{ tag: 'x', attrs: { hex: 'DEADBEEF', num: '0812.34-56', empty: '' } },
	{
		tag: 'a',
		attrs: {},
		content: [
			{ tag: 'b', attrs: { k: 'v' }, content: [{ tag: 'c', attrs: {}, content: new Uint8Array([9, 8, 7]) }] },
			{ tag: 'd', attrs: {} }
		]
	},
	{ tag: 'a', attrs: {}, content: new Uint8Array(0) }
]

for (const [i, node] of ROUND_TRIPS.entries()) {
	test(`round-trip #${i + 1} (${node.tag})`, () => {
		const decoded = decodeNode(encodeNode(node))
		assert.deepEqual(decoded, node)
	})
}

test('double-byte dictionary token round-trips', () => {
	// 'active' is encoded through the double-byte dictionary (dict 0, index 1)
	const node = { tag: 'a', attrs: { zz: 'active' } }
	const encoded = encodeNode(node)
	assert.ok(encoded.includes(236), 'expected a DICTIONARY_0 tag byte in the encoding')
	assert.deepEqual(decodeNode(encoded), node)
})

test('decoder rejects a truncated frame with a structured error', () => {
	assert.throws(
		() => decodeNode(new Uint8Array([0, 248])),
		(err) => err.name === 'CodecError' && err.code === 'codec/end-of-stream'
	)
})

test('decoder rejects nesting beyond the depth cap', () => {
	let node = { tag: 'leaf', attrs: {} }
	for (let i = 0; i < 600; i++) {
		node = { tag: 'n', attrs: {}, content: [node] }
	}

	assert.throws(
		() => decodeNode(encodeNode(node)),
		(err) => err.name === 'CodecError' && err.code === 'codec/depth-exceeded'
	)
})

test('decoder inflates a compressed frame', () => {
	const node = { tag: 'a', attrs: { zz: '628123@s.whatsapp.net' } }
	const plain = encodeNode(node)
	const compressed = new Uint8Array(deflateSync(plain.subarray(1)))
	const frame = new Uint8Array(compressed.length + 1)
	frame[0] = 2 // compression flag bit
	frame.set(compressed, 1)
	assert.deepEqual(decodeNode(frame), node)
})

test('encoder drops non-string attr values instead of inventing bytes', () => {
	const decoded = decodeNode(encodeNode({ tag: 'a', attrs: { keep: '1', drop: undefined } }))
	assert.deepEqual(decoded.attrs, { keep: '1' })
})
