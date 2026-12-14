// fix323-media-tap-removed-shape.test.mjs — batch 3.0.23 item
// 103 (HB-676 addendum 105): a tap event whose removed field was
// a truthy non-boolean was judged a live tap, so the handler
// reacted to a withdrawn reaction. A present non-boolean removed
// now drops the event like an unreadable one. Trials fail
// without the fix; controls pin boolean and absent readings.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

test('item 103: a non-boolean removed drops the tap instead of judging it live', () => {
	let captured
	let handlerCalls = 0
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
		{ allow: () => true }
	)
	const tap = (removed) => ({
		key: { chat: '628123@s.whatsapp.net', id: 'm1' },
		reactor: '628123@s.whatsapp.net',
		emoji: 'x',
		timestampMs: Date.now(),
		...(removed !== undefined ? { removed } : {})
	})
	captured(tap(1))
	captured(tap('yes'))
	assert.equal(handlerCalls, 0, 'malformed removed readings never reach the handler')
	captured(tap(true))
	assert.equal(handlerCalls, 0, 'a withdrawn reaction stays withdrawn')
	captured(tap(false))
	assert.equal(handlerCalls, 1)
	captured(tap(undefined))
	assert.equal(handlerCalls, 2, 'an absent removed is a live tap')
	watcher.stop()
})
