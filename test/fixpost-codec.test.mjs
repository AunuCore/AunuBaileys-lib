// Fix-post regression tests: codec (HB-573, HB-574, HB-575, CD-002/HB-507 facet).
// Every test here is written to fail against the pre-fix code.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode, encodeNode, parseJid } from '../dist/esm/kernel/codec/index.js'

const isCodecError = (code) => (err) => err.name === 'CodecError' && err.code === code

// --- HB-573: nested JID string recursion must be depth-capped ---------------

const nestedPairFrame = (n) => {
	const bytes = [0, 248, 3, 252, 1, 97, 252, 1, 106]
	for (let i = 0; i < n; i++) bytes.push(250)
	bytes.push(0, 3)
	for (let i = 0; i < n - 1; i++) bytes.push(3)
	return new Uint8Array(bytes)
}

test('HB-573: shallow nested JID_PAIR still decodes', () => {
	const node = decodeNode(nestedPairFrame(10))
	assert.equal(typeof node.attrs.j, 'string')
})

test('HB-573: deeply nested JID_PAIR fails with a structured CodecError, not a raw RangeError', () => {
	assert.throws(() => decodeNode(nestedPairFrame(10000)), isCodecError('codec/depth-exceeded'))
})

test('HB-573: deeply nested AD_JID user recursion is capped too', () => {
	// Each AD level: tag 247, domainType 1 (lid), device 7, then the user string.
	const bytes = [0, 248, 3, 252, 1, 97, 252, 1, 106]
	for (let i = 0; i < 10000; i++) bytes.push(247, 1, 7)
	// Innermost user: nibble-packed '123'
	bytes.push(255, 130, 0x12, 0x3f)
	assert.throws(() => decodeNode(new Uint8Array(bytes)), isCodecError('codec/depth-exceeded'))
})

// --- HB-574: leading-zero device must survive the round trip ----------------

test('HB-574: JIDs with leading-zero devices round-trip byte-for-byte as strings', () => {
	for (const jid of ['628123:007@lid', '628123:00@s.whatsapp.net', '628123:01@lid', '628999:0009@hosted']) {
		const decoded = decodeNode(encodeNode({ tag: 'a', attrs: { j: jid } }))
		assert.equal(decoded.attrs.j, jid)
	}
})

test('HB-574: canonical device form still uses the compact AD form and round-trips', () => {
	assert.equal(parseJid('628123:007@lid')?.device, 7)
	const encoded = encodeNode({ tag: 'a', attrs: { j: '628123:7@lid' } })
	assert.ok(encoded.includes(247))
	assert.equal(decodeNode(encoded).attrs.j, '628123:7@lid')
})

// --- HB-575: server-less INTEROP_JID in a non-final attribute position ------

// Interop value bytes: user nibble-packed '123' with device 5 (255 130 18 3f),
// device uint16 5, integrator uint16 7.
const interopHead = [245, 255, 130, 0x12, 0x3f, 0, 5, 0, 7]

test('HB-575: interop with a server in the last attribute position (control)', () => {
	const frame = new Uint8Array([0, 248, 3, 252, 1, 97, 252, 1, 106, ...interopHead, 3])
	assert.equal(decodeNode(frame).attrs.j, '7-123:5@s.whatsapp.net')
})

test('HB-575: interop without a server in the last attribute position (control)', () => {
	const frame = new Uint8Array([0, 248, 3, 252, 1, 97, 252, 1, 106, ...interopHead])
	assert.equal(decodeNode(frame).attrs.j, '7-123:5@interop')
})

test('HB-575: interop without a server followed by another attribute decodes both attributes', () => {
	const frame = new Uint8Array([0, 248, 5, 252, 1, 97, 252, 1, 106, ...interopHead, 252, 1, 107, 109])
	const node = decodeNode(frame)
	assert.equal(node.attrs.j, '7-123:5@interop')
	assert.equal(node.attrs.k, 'query')
})

test('HB-575: interop with a server followed by another attribute still decodes greedily', () => {
	const frame = new Uint8Array([0, 248, 5, 252, 1, 97, 252, 1, 106, ...interopHead, 3, 252, 1, 107, 109])
	const node = decodeNode(frame)
	assert.equal(node.attrs.j, '7-123:5@s.whatsapp.net')
	assert.equal(node.attrs.k, 'query')
})

// --- CD-002 (HB-507 facet): '__proto__' is an ordinary attribute key --------

test('CD-002: a decoded __proto__ attribute is kept as an own data key without polluting prototypes', () => {
	const key = [...new TextEncoder().encode('__proto__')]
	const val = [...new TextEncoder().encode('polluted')]
	const frame = new Uint8Array([0, 248, 3, 252, 1, 97, 252, key.length, ...key, 252, val.length, ...val])
	const node = decodeNode(frame)
	assert.equal(Object.prototype.hasOwnProperty.call(node.attrs, '__proto__'), true)
	assert.equal(node.attrs['__proto__'], 'polluted')
	assert.deepEqual(Object.keys(node.attrs), ['__proto__'])
	assert.equal({}.polluted, undefined)
	assert.equal(Object.getPrototypeOf(node.attrs), Object.prototype)
})

test('CD-002: __proto__ survives an encode -> decode round trip alongside other keys', () => {
	const attrs = JSON.parse('{"__proto__":"x","a":"1"}')
	const node = decodeNode(encodeNode({ tag: 'a', attrs }))
	assert.deepEqual(Object.keys(node.attrs).sort(), ['__proto__', 'a'])
	assert.equal(node.attrs['__proto__'], 'x')
	assert.equal(node.attrs.a, '1')
	assert.equal({}.x, undefined)
})
