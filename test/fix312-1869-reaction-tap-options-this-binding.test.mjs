// fix1869 (HB-775 addendum 24): ReactionTapWatcher stored
// allow/now bare (method predicate/clock read the watcher,
// not the host options) and called the source's
// unsubscribe with the watcher as `this`. allow/now bind
// to options; the unsubscribe binds to its source.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

const NOW = 1700000000000
const tap = () => ({
	key: { chat: '628111@s.whatsapp.net', id: 'M1' },
	emoji: '❤️',
	reactor: '628222@s.whatsapp.net',
	timestampMs: NOW
})

test('fix1869: method allow/now and source unsubscribe keep their owners', () => {
	const source = {
		handler: undefined,
		unsubs: 0,
		onReaction(handler) {
			this.handler = handler
			return function () {
				this.unsubs = (this.unsubs ?? 0) + 1
			}
		}
	}
	const options = {
		allows: 0,
		nows: 0,
		allow() {
			this.allows = (this.allows ?? 0) + 1
			return true
		},
		now() {
			this.nows = (this.nows ?? 0) + 1
			return NOW
		}
	}
	const handled = []
	const watcher = new ReactionTapWatcher(source, (event) => handled.push(event), options)
	source.handler(tap())
	assert.equal(handled.length, 1)
	assert.equal(options.allows, 1, 'allow state lands on options')
	assert.ok(options.nows >= 1, 'now state lands on options')
	watcher.stop()
	assert.equal(source.unsubs, 1, 'unsubscribe state lands on the source')
})

test('fix1869: an async unsubscribe binds to its source', async () => {
	const source = {
		unsubs: 0,
		onReaction() {
			return Promise.resolve(function () {
				this.unsubs = (this.unsubs ?? 0) + 1
			})
		}
	}
	const watcher = new ReactionTapWatcher(source, () => {}, { allow: () => true, now: () => NOW })
	await new Promise((resolve) => setTimeout(resolve, 10))
	watcher.stop()
	assert.equal(source.unsubs, 1)
})
