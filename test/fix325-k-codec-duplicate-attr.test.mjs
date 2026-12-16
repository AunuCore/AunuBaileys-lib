// fix325-k-codec-duplicate-attr.test.mjs — Batch 3.0.25
// group K, item 190 (HB-1076): the binary-node decoder
// accepted a repeated attribute key last-wins, so a
// malformed frame carrying from=peer,from=attacker flipped
// the stanza identity silently. The decoder now refuses a
// duplicate attribute key on one node with
// codec/duplicate-attr; a single empty or '__proto__' key
// stays legal. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'

const str = (text) => {
	const bytes = new TextEncoder().encode(text)
	return [252, bytes.length, ...bytes]
}

const frame = (listSize, parts) => Uint8Array.from([0, 248, listSize, ...parts.flat()])

test('a node carrying the same attribute twice refuses structured', () => {
	const dup = frame(5, [str('message'), str('from'), str('628111@s.whatsapp.net'), str('from'), str('628444@s.whatsapp.net')])
	assert.throws(() => decodeNode(dup), (error) => error.code === 'codec/duplicate-attr')
})

test('a duplicate id attribute refuses too (identity keys included)', () => {
	const dup = frame(5, [str('message'), str('id'), str('AAAA'), str('id'), str('BBBB')])
	assert.throws(() => decodeNode(dup), (error) => error.code === 'codec/duplicate-attr')
})

test('control: distinct attributes decode normally', () => {
	const ok = frame(5, [str('message'), str('from'), str('628111@s.whatsapp.net'), str('id'), str('AAAA')])
	const node = decodeNode(ok)
	assert.equal(node.tag, 'message')
	assert.equal(node.attrs.from, '628111@s.whatsapp.net')
	assert.equal(node.attrs.id, 'AAAA')
})

test("a single '__proto__' attribute stays legal and is stored as an own key", () => {
	const ok = frame(3, [str('message'), str('__proto__'), str('kept')])
	const node = decodeNode(ok)
	assert.equal(Object.prototype.hasOwnProperty.call(node.attrs, '__proto__'), true)
	assert.equal(node.attrs['__proto__'], 'kept')
})

test('a duplicated __proto__ attribute refuses like any other duplicate', () => {
	const dup = frame(5, [str('message'), str('__proto__'), str('one'), str('__proto__'), str('two')])
	assert.throws(() => decodeNode(dup), (error) => error.code === 'codec/duplicate-attr')
})

test('a duplicate on a child node refuses (the check is per node, at every depth)', () => {
	const child = [248, 5, ...str('enc'), ...str('type'), ...str('pkmsg'), ...str('type'), ...str('msg')]
	const parent = frame(2, [str('message'), [248, 1, ...child]])
	assert.throws(() => decodeNode(parent), (error) => error.code === 'codec/duplicate-attr')
})

test('control: the same key on two sibling nodes is not a duplicate', () => {
	const bytes = encodeNode({
		tag: 'message',
		attrs: { from: '628111@s.whatsapp.net' },
		content: [
			{ tag: 'enc', attrs: { type: 'pkmsg' } },
			{ tag: 'enc', attrs: { type: 'msg' } }
		]
	})
	const node = decodeNode(bytes)
	assert.equal(node.content.length, 2)
	assert.equal(node.content[0].attrs.type, 'pkmsg')
	assert.equal(node.content[1].attrs.type, 'msg')
})
