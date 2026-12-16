// HUNT Gelombang 1-A regression tests: codec (decode/encode/jid/packed)
// and BoundedMap. Every test here fails against the pre-fix code except
// the ones explicitly marked as guards for already-correct behaviour.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	decodeNode,
	encodeNode,
	formatJid,
	isJid,
	parseJid
} from '../dist/esm/kernel/codec/index.js'
import { BoundedMap } from '../dist/esm/store/index.js'

const isCodecError = (code) => (err) => err.name === 'CodecError' && err.code === code
const isConfigError = (code) => (err) => err.name === 'ConfigError' && err.code === code

// Frame builder for a one-attr node { tag: 'a', attrs: { j: <raw value bytes> } }.
const attrFrame = (valueBytes) => new Uint8Array([0, 248, 3, 252, 1, 97, 252, 1, 106, ...valueBytes])

// --- Decoder: frame input shape -------------------------------------------

test('decoder rejects a non-Uint8Array frame with a structured error, not a raw TypeError', () => {
	for (const bad of [null, undefined, 'abc', [0, 248, 1], 42]) {
		assert.throws(() => decodeNode(bad), isCodecError('codec/invalid-frame'))
	}
})

test('decoder rejects trailing bytes after the node', () => {
	assert.throws(() => decodeNode(new Uint8Array([0, 248, 1, 252, 1, 97, 99, 99])), isCodecError('codec/trailing-bytes'))
})

// --- Decoder: JID forms -----------------------------------------------------

test('decoder rejects an AD JID with an unknown domain type instead of defaulting the server', () => {
	// AD_JID(247), domain 77, device 2, user = nibble-packed '123'
	assert.throws(() => decodeNode(attrFrame([247, 77, 2, 255, 130, 18, 63])), isCodecError('codec/invalid-domain-type'))
})

test('decoder still accepts the four mapped AD domain types', () => {
	for (const [domain, server] of [[0, 's.whatsapp.net'], [1, 'lid'], [128, 'hosted'], [129, 'hosted.lid']]) {
		const node = decodeNode(attrFrame([247, domain, 2, 255, 130, 18, 63]))
		assert.equal(node.attrs.j, `123:2@${server}`)
	}
})

test('decoder rejects an FB JID without a server part', () => {
	// FB_JID(246), user nibble '123', device uint16 5, server LIST_EMPTY(0)
	assert.throws(() => decodeNode(attrFrame([246, 255, 130, 18, 63, 0, 5, 0])), isCodecError('codec/invalid-fb-jid'))
})

// --- Decoder: packed nibble/hex --------------------------------------------

test('decoder rejects nibble value 15 in a real character position', () => {
	// NIBBLE_8, 2 packed bytes: (1,15) (2,3) — 15 is pad-only, never a character
	assert.throws(() => decodeNode(attrFrame([255, 2, 0x1f, 0x23])), isCodecError('codec/invalid-nibble'))
})

test('decoder rejects a packed odd-length string whose pad nibble is not 15', () => {
	// NIBBLE_8, length byte 0x81 (1 byte, odd), byte (1,7): pad is 7, not 15
	assert.throws(() => decodeNode(attrFrame([255, 0x81, 0x17])), isCodecError('codec/invalid-nibble'))
	// HEX_8, same shape
	assert.throws(() => decodeNode(attrFrame([251, 0x81, 0x17])), isCodecError('codec/invalid-hex'))
})

test('decoder still accepts a correctly padded odd-length packed string', () => {
	const node = decodeNode(encodeNode({ tag: 'a', attrs: { j: '123' } }))
	assert.equal(node.attrs.j, '123')
})

// Guard (already correct before the hunt): a huge claimed BINARY_32 length
// is rejected by the EOS check, not allocated.
test('guard: decoder rejects a 0xFFFFFFFF BINARY_32 length claim with EOS', () => {
	assert.throws(
		() => decodeNode(new Uint8Array([0, 248, 2, 252, 1, 97, 254, 255, 255, 255, 255])),
		isCodecError('codec/end-of-stream')
	)
})

// --- Encoder: JID representability ------------------------------------------

test('encoder round-trips a device JID whose server has no domain mapping', () => {
	for (const jid of ['123:5@g.us', '123:5@broadcast', '123:5@newsletter', '123:5@custom.server']) {
		const decoded = decodeNode(encodeNode({ tag: 'a', attrs: { j: jid } }))
		assert.equal(decoded.attrs.j, jid)
	}
})

test('encoder round-trips a device index above the AD byte range instead of truncating it', () => {
	const decoded = decodeNode(encodeNode({ tag: 'a', attrs: { j: '628123:300@lid' } }))
	assert.equal(decoded.attrs.j, '628123:300@lid')
})

test('encoder still uses the compact AD form for a mapped server and device', () => {
	const encoded = encodeNode({ tag: 'a', attrs: { j: '628999:2@lid' } })
	assert.ok(encoded.includes(247), 'expected an AD_JID tag byte')
	assert.equal(decodeNode(encoded).attrs.j, '628999:2@lid')
})

// --- Encoder: input shape ----------------------------------------------------

test('encoder rejects a non-plain-record attribute bag with a structured error', () => {
	for (const attrs of ['xy', ['v1'], new Map([['k', 'v']]), 42, new Uint8Array([1])]) {
		assert.throws(() => encodeNode({ tag: 'a', attrs }), isCodecError('codec/invalid-attrs'))
	}
})

test('encoder rejects malformed children instead of silently dropping them', () => {
	assert.throws(() => encodeNode({ tag: 'a', attrs: {}, content: [null] }), isCodecError('codec/invalid-node'))
	assert.throws(() => encodeNode({ tag: 'a', attrs: {}, content: [{ tag: 123, attrs: {} }] }), isCodecError('codec/invalid-node'))
	assert.throws(
		() => encodeNode({ tag: 'a', attrs: {}, content: [{ tag: 'b', attrs: {} }, 'stray'] }),
		isCodecError('codec/invalid-node')
	)
})

test('encoder rejects a list size above the 16-bit wire header instead of truncating it', () => {
	const attrs = {}
	for (let i = 0; i < 40000; i++) {
		attrs[`k${i}`] = 'v'
	}

	assert.throws(() => encodeNode({ tag: 'a', attrs }), isCodecError('codec/list-too-large'))

	const children = []
	for (let i = 0; i < 65536; i++) {
		children.push({ tag: 'b', attrs: {} })
	}

	assert.throws(() => encodeNode({ tag: 'a', attrs: {}, content: children }), isCodecError('codec/list-too-large'))
})

// --- JID helpers --------------------------------------------------------------

test('formatJid rejects non-string parts and an empty server with a structured error', () => {
	assert.throws(() => formatJid(null, 's.whatsapp.net'), isCodecError('codec/invalid-jid'))
	assert.throws(() => formatJid('user', ''), isCodecError('codec/invalid-jid'))
	assert.throws(() => formatJid('user', 42), isCodecError('codec/invalid-jid'))
})

test('formatJid rejects a device outside the uint16 wire range instead of stringifying it', () => {
	for (const device of [Number.NaN, 1.5, -1, 65536, Number.POSITIVE_INFINITY]) {
		assert.throws(() => formatJid('user', 'lid', device), isCodecError('codec/invalid-jid-device'))
	}

	assert.equal(formatJid('user', 'lid', 65535), 'user:65535@lid')
	assert.equal(formatJid('user', 'lid', 0), 'user:0@lid')
})

test('parseJid rejects a device digit string too large to be a safe integer', () => {
	assert.equal(parseJid('628123:999999999999999999999@lid'), undefined)
	assert.equal(isJid('628123:999999999999999999999@lid'), false)
})

// Guard (already correct before the hunt): predicates never throw on
// non-string or empty input.
test('guard: parseJid and isJid tolerate non-string and empty input', () => {
	assert.equal(parseJid(null), undefined)
	assert.equal(parseJid(''), undefined)
	assert.equal(isJid(42), false)
	assert.equal(isJid('628123@s.whatsapp.net'), true)
})

// --- BoundedMap ----------------------------------------------------------------

test('BoundedMap constructor rejects invalid maxEntries with a structured ConfigError', () => {
	for (const maxEntries of [0, -1, 1.5, Number.NaN, '3', undefined]) {
		assert.throws(() => new BoundedMap({ maxEntries }), isConfigError('config/invalid-max-entries'))
	}
})

test('BoundedMap constructor rejects missing options with a structured ConfigError, not a raw TypeError', () => {
	assert.throws(() => new BoundedMap(null), isConfigError('config/invalid-options'))
	assert.throws(() => new BoundedMap(), isConfigError('config/invalid-options'))
})

test('BoundedMap constructor rejects an invalid ttlMs with a structured ConfigError', () => {
	for (const ttlMs of [Number.NaN, -5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '100']) {
		assert.throws(() => new BoundedMap({ maxEntries: 2, ttlMs }), isConfigError('config/invalid-ttl'))
	}
})

test('BoundedMap constructor rejects a non-function clock with a structured ConfigError', () => {
	assert.throws(() => new BoundedMap({ maxEntries: 2, now: 42 }), isConfigError('config/invalid-clock'))
})

test('fix: onEvict fires for capacity evictions with the evicted key and value (HB-524)', () => {
	const evicted = []
	const map = new BoundedMap({ maxEntries: 2, onEvict: (key, value) => evicted.push([key, value]) })
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	assert.deepEqual(evicted, [['a', 1]])
	assert.equal(map.size, 2)
	assert.equal(map.get('a'), undefined)
	assert.equal(map.get('b'), 2)
	assert.equal(map.get('c'), 3)
	// Replacing a key is not an eviction; an explicit delete is not one either.
	map.set('b', 20)
	map.delete('c')
	assert.deepEqual(evicted, [['a', 1]])
})

test('fix: onEvict does not fire for TTL expiry, and a throwing hook cannot break insertion (HB-524)', () => {
	let now = 0
	const evicted = []
	const map = new BoundedMap({ maxEntries: 2, ttlMs: 100, now: () => now, onEvict: (key, value) => evicted.push([key, value]) })
	map.set('a', 1)
	now = 200 // 'a' expired
	map.set('b', 2)
	assert.deepEqual(evicted, [])
	assert.equal(map.get('a'), undefined)

	// A throwing hook still runs — the evicted entry is reported — but
	// its throw is contained, so insertion succeeds and the map stays
	// within its cap.
	const reported = []
	const throwing = new BoundedMap({
		maxEntries: 1,
		onEvict: (key, value) => {
			reported.push([key, value])
			throw new Error('hook exploded')
		}
	})
	throwing.set('x', 1)
	assert.doesNotThrow(() => throwing.set('y', 2))
	assert.deepEqual(reported, [['x', 1]])
	assert.equal(throwing.size, 1)
	assert.equal(throwing.get('y'), 2)
	assert.equal(throwing.get('x'), undefined)
})

test('fix: BoundedMap constructor rejects a non-function onEvict with a structured ConfigError (HB-524)', () => {
	assert.throws(() => new BoundedMap({ maxEntries: 2, onEvict: 'yes' }), isConfigError('config/invalid-eviction-hook'))
})

test('BoundedMap has() reports a key whose stored value is undefined', () => {
	const map = new BoundedMap({ maxEntries: 2 })
	map.set('a', undefined)
	assert.equal(map.has('a'), true)
	assert.equal(map.size, 1)
	assert.equal(map.get('a'), undefined)
	assert.equal(map.has('missing'), false)
})

test('BoundedMap set() prunes expired entries before choosing an LRU victim', () => {
	let now = 0
	const map = new BoundedMap({ maxEntries: 2, ttlMs: 100, now: () => now })
	map.set('a', 1) // expires at 100
	now = 10
	map.set('b', 2) // expires at 110
	now = 50
	map.get('a') // refresh a's recency; its expiry stays 100
	now = 105 // a expired, b still live
	map.set('c', 3)
	assert.equal(map.get('b'), 2, 'live entry b must not be evicted in favour of expired a')
	assert.equal(map.get('c'), 3)
	assert.equal(map.get('a'), undefined)
})

test('BoundedMap snapshots its options: later mutation of the options object changes nothing', () => {
	const options = { maxEntries: 2 }
	const map = new BoundedMap(options)
	options.maxEntries = 99
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	assert.equal(map.size, 2)
	assert.equal(map.get('a'), undefined)
})

test('BoundedMap delete() reports an expired entry as already absent', () => {
	let now = 0
	const map = new BoundedMap({ maxEntries: 4, ttlMs: 100, now: () => now })
	map.set('k', 'v')
	now = 200
	assert.equal(map.delete('k'), false)
	assert.equal(map.size, 0)
	map.set('x', 'y')
	assert.equal(map.delete('x'), true)
})
