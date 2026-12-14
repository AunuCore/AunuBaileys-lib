// fix323-media-watcher-async-unsubscribe-liveness.test.mjs —
// batch 3.0.23 item 102 (HB-899 addendum 12): an async-resolved
// unsubscribe handle that was a revoked callable was stored as
// live, so stop() could never release the handler. It now takes
// the non-function verdict: the watcher stops inert and counts
// the failure. Trials fail without the fix; controls pin a
// healthy async handle releasing on stop().

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

// A native promise can only fulfil with a proxy that is revoked
// after resolution (resolving with an already-revoked proxy
// rejects during the thenable check), so the handle is revoked
// once the promise already carries it.
const revokedAfterResolve = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	const promise = Promise.resolve(proxy)
	revoke()
	return promise
}
const tap = () => ({
	key: { chat: '628123@s.whatsapp.net', id: 'm1' },
	reactor: '628123@s.whatsapp.net',
	emoji: 'x',
	timestampMs: Date.now(),
	removed: false
})
const flush = async () => {
	await Promise.resolve()
	await Promise.resolve()
}

test('item 102: an async-resolved revoked unsubscribe stops the watcher inert instead of leaking the handler', async () => {
	let captured
	let handlerCalls = 0
	const source = {
		onReaction: (fn) => {
			captured = fn
			return revokedAfterResolve()
		}
	}
	const watcher = new ReactionTapWatcher(
		source,
		() => {
			handlerCalls += 1
		},
		{ allow: () => true }
	)
	await flush()
	assert.equal(watcher.handlerErrorCount, 1, 'the dead handle counts as a subscription failure')
	captured(tap())
	assert.equal(handlerCalls, 0, 'the orphaned handler stays inert')
	watcher.stop()
	captured(tap())
	assert.equal(handlerCalls, 0)
})

test('item 102 control: a healthy async unsubscribe is stored and released by stop()', async () => {
	let captured
	let released = 0
	let handlerCalls = 0
	const source = {
		onReaction: (fn) => {
			captured = fn
			return Promise.resolve(() => {
				released += 1
			})
		}
	}
	const watcher = new ReactionTapWatcher(
		source,
		() => {
			handlerCalls += 1
		},
		{ allow: () => true }
	)
	await flush()
	captured(tap())
	assert.equal(handlerCalls, 1)
	watcher.stop()
	assert.equal(released, 1, 'stop() releases the handler through the resolved handle')
	captured(tap())
	assert.equal(handlerCalls, 1)
})
