// fix326-b7-media-ports-clock — batch 3.0.26 item 118
// (HB-1004 addendum 315): revoked clocks passed the
// typeof gates of RecentMessageStore, ReactionTapWatcher,
// and PhotoReactions (the last failing inside
// BoundedMap with another layer's code). The liveness
// probe now binds all three clocks to their own
// invalid-options verdicts. Trials fail without the
// fix; controls pin live clocks and the call-site
// hardening for live-but-broken clocks.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const revokedClock = () => {
	const { proxy, revoke } = Proxy.revocable(() => 1700000000000, {})
	revoke()
	return proxy
}

const tapSource = () => ({
	onReaction: () => () => {}
})

test('item 118: revoked clocks refuse at construction with each port verdict', () => {
	assert.throws(() => new RecentMessageStore({ now: revokedClock() }), hasCode('runtime/recent-store-invalid-options'))
	assert.throws(
		() => new ReactionTapWatcher(tapSource(), () => {}, { allow: () => true, now: revokedClock() }),
		hasCode('runtime/reaction-tap-invalid-options')
	)
	assert.throws(
		() =>
			new PhotoReactions({
				upload: async () => ({ url: 'https://media.example/x' }),
				send: async () => {},
				now: revokedClock()
			}),
		hasCode('runtime/photo-reaction-invalid-options')
	)
})

test('item 118: controls — live clocks construct, live-but-throwing clocks keep call-site verdicts', () => {
	const store = new RecentMessageStore({ now: () => 1700000000000 })
	assert.equal(store.size, 0)
	const throwing = new RecentMessageStore({
		now: () => {
			throw new Error('clock boom')
		}
	})
	assert.throws(
		() =>
			throwing.remember({
				id: 'm1',
				chatId: '628111@s.whatsapp.net',
				from: '628111@s.whatsapp.net',
				fromMe: false,
				timestamp: 1700000000,
				content: { text: 'hi' }
			}),
		hasCode('runtime/recent-store-clock-failed')
	)
	const watcher = new ReactionTapWatcher(tapSource(), () => {}, { allow: () => true, now: () => 1700000000000 })
	watcher.stop()
})
