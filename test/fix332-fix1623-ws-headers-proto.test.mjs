// fix332-fix1623 — batch 3.0.32 item 55 (HB-982 addendum 193,
// run-3073): a '__proto__' header name passes the token regex,
// but snapshotWsHeaders assigned it onto a plain object — the
// assignment invoked the prototype setter instead of creating
// an own property, silently dropping the header instead of
// snapshotting it (or refusing it structured). Entries are now
// defined, so the header survives as an own property.

import assert from 'node:assert/strict'
import test from 'node:test'

import { snapshotWsHeaders } from '../dist/esm/kernel/transport/ws-transport.js'

test('fix1623: a __proto__ header survives the snapshot as an own property', () => {
	const headers = JSON.parse('{"__proto__":"proto-value","x-normal":"1"}')
	const snapshot = snapshotWsHeaders(headers)
	assert.equal(Object.prototype.hasOwnProperty.call(snapshot, '__proto__'), true, 'the header is an own property, not dropped')
	assert.equal(snapshot['__proto__'], 'proto-value')
	assert.equal(snapshot['x-normal'], '1')
	assert.equal(Object.getPrototypeOf(snapshot), Object.prototype, 'the snapshot prototype is untouched')
})

test('fix1623: ordinary headers snapshot unchanged', () => {
	const snapshot = snapshotWsHeaders({ 'x-a': '1', 'x-b': '2' })
	assert.deepEqual(snapshot, { 'x-a': '1', 'x-b': '2' })
})

test('fix1623: an over-cap header set still refuses structured', () => {
	const headers = {}
	for (let i = 0; i < 65; i++) {
		headers[`x-h-${i}`] = 'v'
	}

	assert.throws(() => snapshotWsHeaders(headers), (err) => err && err.code === 'transport/bad-options')
})
