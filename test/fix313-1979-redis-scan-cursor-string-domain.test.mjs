// fix313-1979-redis-scan-cursor-string-domain.test.mjs —
// HB-982 addendum 223 (batch 3.1.3 item 309): a string SCAN
// cursor was accepted verbatim (garbage and 100.000-char
// strings rode into the next SCAN call) while the number form
// was domain-judged. The string form now takes the canonical
// unsigned-decimal domain verdict at both walk sites.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RedisKeyValueStore } from '../dist/esm/store/auth-state.js'

const storeAnswering = (firstCursor) => {
	let scanCalls = 0
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => [],
		scan: async () => {
			scanCalls += 1
			return scanCalls === 1 ? [firstCursor, []] : ['0', []]
		}
	}
	return { store: new RedisKeyValueStore(client, 'auth:'), calls: () => scanCalls }
}

const BAD_CURSORS = ['garbage-cursor', 'x'.repeat(100_000), '-1', '1.5', '007', '00', '', ' 9', '9 ', '184467440737095516160']

test('list() refuses a non-domain string cursor without a second SCAN', async () => {
	for (const cursor of BAD_CURSORS) {
		const { store, calls } = storeAnswering(cursor)
		await assert.rejects(store.list('session:'), (err) => err && err.code === 'auth-state/corrupt-record', `cursor=${cursor.slice(0, 24)}`)
		assert.equal(calls(), 1, `cursor=${cursor.slice(0, 24)} must not ride into a second SCAN`)
	}
})

test('listForTrim() refuses a non-domain string cursor without a second SCAN', async () => {
	for (const cursor of BAD_CURSORS) {
		const { store, calls } = storeAnswering(cursor)
		await assert.rejects(
			store.listForTrim('session:', () => true),
			(err) => err && err.code === 'auth-state/corrupt-record',
			`cursor=${cursor.slice(0, 24)}`
		)
		assert.equal(calls(), 1, `cursor=${cursor.slice(0, 24)} must not ride into a second SCAN`)
	}
})

test('control: canonical string and number cursors walk normally', async () => {
	for (const cursor of ['0', '9', '18446744073709551615', 9]) {
		const { store } = storeAnswering(cursor)
		assert.deepEqual(await store.list('session:'), [], `cursor=${String(cursor)}`)
		const trim = storeAnswering(cursor)
		assert.deepEqual((await trim.store.listForTrim('session:', () => true)).keys, [], `cursor=${String(cursor)}`)
	}
})
