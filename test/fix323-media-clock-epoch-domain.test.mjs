// fix323-media-clock-epoch-domain.test.mjs — batch 3.0.23 item 44
// (HB-974 addendum 40): a finite media clock outside the epoch-ms
// domain pinned TTL entries forever and dropped fresh taps
// silently. Trials fail without the fix; controls pin in-domain
// clocks.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const OUT_OF_DOMAIN = 1e21

const storedMessage = () => ({
	id: 'm1',
	chatId: '628123@s.whatsapp.net',
	from: '628123@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000,
	content: { conversation: 'hi' }
})

test('item 44: RecentMessageStore refuses an out-of-domain clock reading instead of pinning the entry', () => {
	let reading = OUT_OF_DOMAIN
	const store = new RecentMessageStore({ ttlMs: 1_000, now: () => reading })
	assert.throws(() => store.remember(storedMessage()), hasCode('runtime/recent-store-clock-failed'))
	// Control: an in-domain clock stores and expires normally.
	reading = 1_700_000_000_000
	store.remember(storedMessage())
	assert.ok(store.get('628123@s.whatsapp.net', 'm1'))
	reading += 10_000
	assert.equal(store.get('628123@s.whatsapp.net', 'm1'), undefined)
})

test('item 44: BoundedMap entries expire under an out-of-domain clock instead of pinning', () => {
	let reading = OUT_OF_DOMAIN
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 1_000, now: () => reading })
	map.set('k', 'v')
	assert.equal(map.get('k'), undefined, 'an unreadable clock can never prove an entry fresh')
	// Control: in-domain clock keeps the entry until its TTL.
	reading = 1_700_000_000_000
	map.set('k', 'v')
	assert.equal(map.get('k'), 'v')
	reading += 10_000
	assert.equal(map.get('k'), undefined)
})

test('item 44: ReactionTapWatcher judges taps by the wall clock when its clock leaves the domain', () => {
	let handlerCalls = 0
	let captured
	const source = {
		onReaction: (fn) => {
			captured = fn
			return () => {}
		}
	}
	const watcher = new ReactionTapWatcher(
		source,
		() => {
			handlerCalls += 1
		},
		{ allow: () => true, now: () => OUT_OF_DOMAIN }
	)
	captured({
		key: { chat: '628123@s.whatsapp.net', id: 'm1' },
		reactor: '628123@s.whatsapp.net',
		emoji: 'x',
		timestampMs: Date.now(),
		removed: false
	})
	assert.equal(handlerCalls, 1, 'a fresh tap is handled, not dropped as stale')
	watcher.stop()
})
