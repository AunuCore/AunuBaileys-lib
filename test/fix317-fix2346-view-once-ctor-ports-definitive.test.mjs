// fix2346 (HB-631 addendum 38): a lawful ViewOnceDownloader
// download port, options record, recent store instance, or
// getMessage port, and a lawful RecentMessageStore options
// record or clock, carrying a definitive refusal field
// still constructed. Each now refuses its surface's
// invalid-options verdict; empty refusal fields stay
// lawful on the function/instance carriers. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err && err.code === code
const makeParts = () => ({
	download: async () => new Uint8Array([1]),
	store: new RecentMessageStore({ now: () => 1_700_000_000_000 }),
	getMessage: async () => undefined,
	now: () => 1_700_000_000_000
})
const buildDownloader = (parts, options = {}) =>
	new ViewOnceDownloader(parts.download, { recentMessages: parts.store, getMessage: parts.getMessage, ...options })

test('fix2346 control: clean and empty-refusal carriers construct', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const parts = makeParts()
		Object.assign(parts.download, refusal)
		Object.assign(parts.store, refusal)
		Object.assign(parts.getMessage, refusal)
		Object.assign(parts.now, refusal)
		const downloader = buildDownloader(parts)
		assert.equal(downloader.recentMessages, parts.store)
		const store = new RecentMessageStore({ now: parts.now })
		assert.equal(store.size, 0)
		downloader.dispose()
		store.dispose()
	}
})

test('fix2346: definitive downloader carriers refuse view-once-invalid-options', () => {
	for (const refusal of [{ error: 'port failed' }, { acknowledged: false }]) {
		for (const mark of [
			(parts) => Object.assign(parts.download, refusal),
			(parts) => Object.assign(parts.store, refusal),
			(parts) => Object.assign(parts.getMessage, refusal)
		]) {
			const parts = makeParts()
			mark(parts)
			assert.throws(() => buildDownloader(parts), hasCode('runtime/view-once-invalid-options'))
		}

		const parts = makeParts()
		assert.throws(
			() => buildDownloader(parts, refusal),
			hasCode('runtime/view-once-invalid-options')
		)
	}
})

test('fix2346: definitive store options and clock refuse recent-store-invalid-options', () => {
	for (const refusal of [{ error: 'store failed' }, { acknowledged: false }]) {
		assert.throws(() => new RecentMessageStore({ ...refusal }), hasCode('runtime/recent-store-invalid-options'))
		const now = Object.assign(() => 1_700_000_000_000, refusal)
		assert.throws(() => new RecentMessageStore({ now }), hasCode('runtime/recent-store-invalid-options'))
	}
})

test('fix2346 contrast: error-only ports keep the invalid-options verdicts', () => {
	assert.throws(() => new ViewOnceDownloader({ error: 'port failed' }), hasCode('runtime/view-once-invalid-options'))
	assert.throws(() => new RecentMessageStore({ now: { error: 'clock failed' } }), hasCode('runtime/recent-store-invalid-options'))
})
