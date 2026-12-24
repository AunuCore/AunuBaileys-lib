// fix2237 (HB-631 addendum 36): RecentMessageStore
// remembered a record whose record, content, media slot,
// or media-key bytes carried a definitive refusal field,
// and served it back as view-once credentials. Each now
// refuses runtime/recent-store-invalid-message and stores
// nothing; empty refusal fields stay lawful. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const CHAT = 'chat-1'
const KEY = new Uint8Array(32).fill(7)
const slot = (extra = {}) => ({ mediaKey: KEY, directPath: '/m/abc', ...extra })
const message = (content, extra = {}) => ({ id: 'M1', chatId: CHAT, content, ...extra })
const complete = (extra = {}) => message({ image: slot() }, extra)
const withRefusal = (bytes, refusal) => {
	const refused = new Uint8Array(bytes)
	Object.assign(refused, refusal)
	return refused
}
const hasCode = (code) => (err) => err && err.code === code

for (const [label, refused] of [
	['record-error', complete({ error: 'read failed' })],
	['content-acknowledged-false', message({ image: slot(), acknowledged: false })],
	['slot-errors-envelope', message({ image: slot({ errors: [{ message: 'read failed' }] }) })],
	['media-key-bytes-error', message({ image: slot({ mediaKey: withRefusal(KEY, { error: 'read failed' }) }) })]
]) {
	test(`fix2237: remember with ${label} refuses invalid-message and stores nothing`, () => {
		const store = new RecentMessageStore()
		assert.throws(() => store.remember(refused), hasCode('runtime/recent-store-invalid-message'))
		assert.equal(store.size, 0)
		assert.equal(store.get(CHAT, 'M1'), undefined)
	})
}

test('fix2237: a refused remember leaves a held good copy untouched', () => {
	const store = new RecentMessageStore()
	store.remember(complete())
	assert.throws(
		() => store.remember(message({ image: slot({ error: 'read failed' }) })),
		hasCode('runtime/recent-store-invalid-message')
	)
	assert.equal(store.size, 1)
	assert.equal(store.get(CHAT, 'M1')?.content?.image?.directPath, '/m/abc')
})

test('fix2237 contrast: an error-only record keeps the invalid-message verdict', () => {
	const store = new RecentMessageStore()
	assert.throws(() => store.remember({ error: 'read failed' }), hasCode('runtime/recent-store-invalid-message'))
	assert.equal(store.size, 0)
})

test('fix2237 control: clean and empty-refusal copies still remember and read back', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }]) {
		const store = new RecentMessageStore()
		store.remember(
			message(
				{ image: slot({ mediaKey: withRefusal(KEY, refusal), ...refusal }), ...refusal },
				refusal
			)
		)
		assert.equal(store.size, 1)
		assert.equal(store.get(CHAT, 'M1')?.content?.image?.directPath, '/m/abc')
	}
})
