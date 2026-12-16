// fix325-k-codec-invalid-utf8.test.mjs — Batch 3.0.25
// group K, item 191 (HB-1077): the binary-node decoder's
// non-fatal TextDecoder collapsed every invalid UTF-8
// sequence to U+FFFD, so two distinct wire ids (0xff,
// 0xfe) decoded to the same string and collided in the
// dedup namespace. Invalid UTF-8 now refuses structured
// with codec/invalid-utf8. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode } from '../dist/esm/kernel/codec/index.js'

const str = (text) => {
	const bytes = new TextEncoder().encode(text)
	return [252, bytes.length, ...bytes]
}

const rawStr = (bytes) => [252, bytes.length, ...bytes]

const frameWithId = (idBytes) =>
	Uint8Array.from([0, 248, 3, ...str('message'), ...str('id'), ...rawStr(idBytes)])

test('an id carrying 0xff refuses structured instead of collapsing to U+FFFD', () => {
	assert.throws(() => decodeNode(frameWithId([0xff])), (error) => error.code === 'codec/invalid-utf8')
})

test('an id carrying 0xfe refuses too (the two ids no longer collide)', () => {
	assert.throws(() => decodeNode(frameWithId([0xfe])), (error) => error.code === 'codec/invalid-utf8')
})

test('a truncated multi-byte sequence refuses', () => {
	assert.throws(() => decodeNode(frameWithId([0xe2, 0x82])), (error) => error.code === 'codec/invalid-utf8')
})

test('an overlong encoding refuses', () => {
	assert.throws(() => decodeNode(frameWithId([0xc0, 0xaf])), (error) => error.code === 'codec/invalid-utf8')
})

test('invalid UTF-8 in an attribute key refuses', () => {
	const frame = Uint8Array.from([0, 248, 3, ...str('message'), ...rawStr([0xff]), ...str('x')])
	assert.throws(() => decodeNode(frame), (error) => error.code === 'codec/invalid-utf8')
})

test('invalid UTF-8 nested in a JID-pair string refuses', () => {
	// Content string via JID_PAIR (250): user is a BINARY_8
	// carrying 0xff, server a plain token string.
	const frame = Uint8Array.from([0, 248, 2, ...str('message'), 250, ...rawStr([0xff]), ...str('s.whatsapp.net')])
	assert.throws(() => decodeNode(frame), (error) => error.code === 'codec/invalid-utf8')
})

test('control: raw binary content stays bytes (not a string decode)', () => {
	const frame = Uint8Array.from([0, 248, 2, ...str('message'), ...rawStr([0x61, 0xff])])
	const node = decodeNode(frame)
	assert.deepEqual([...node.content], [0x61, 0xff])
})

test('control: valid multi-byte UTF-8 decodes exactly', () => {
	const node = decodeNode(frameWithId([0xe2, 0x82, 0xac]))
	assert.equal(node.attrs.id, '€')
})

test('control: plain ASCII ids decode exactly', () => {
	assert.equal(decodeNode(frameWithId([0x41])).attrs.id, 'A')
	assert.equal(decodeNode(frameWithId([0x42])).attrs.id, 'B')
})

test('control: a truncated frame still reports end-of-stream, not invalid-utf8', () => {
	const frame = Uint8Array.from([0, 248, 3, ...str('message'), ...str('id'), 252, 4, 0x41])
	assert.throws(() => decodeNode(frame), (error) => error.code === 'codec/end-of-stream')
})
