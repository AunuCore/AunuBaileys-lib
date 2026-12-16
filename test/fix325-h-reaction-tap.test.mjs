// fix325-h-reaction-tap.test.mjs — batch 3.0.25
// items 7, 8, 112, 171, 172 (HB-982 addendum 123,
// HB-1004 addendum 277, HB-858 addendum 16, HB-899
// addendum 19, HB-676 addendum 130): the tap watcher
// admitted ghost identities and unbounded emoji, let
// a flipping getter answer one identity at the gate
// and another at the handler, stored a dead
// unsubscribe callable verbatim, and orphaned a
// foreign thenable's returned rejection. Trials fail
// without the fixes; controls pin admitted taps.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

const NOW = 1_700_000_000_000

const mkSource = () => {
	const source = {
		handler: undefined,
		unsubscribed: false,
		onReaction(handler) {
			source.handler = handler
			return () => {
				source.unsubscribed = true
			}
		},
		emit(event) {
			source.handler(event)
		}
	}
	return source
}

const tap = (extra = {}) => ({
	key: { chat: '628111@s.whatsapp.net', id: 'M1' },
	emoji: '❤️',
	reactor: '628222@s.whatsapp.net',
	timestampMs: NOW,
	...extra
})

const mkWatcher = (source, handled, options = {}) =>
	new ReactionTapWatcher(source, (event) => handled.push(event), { allow: () => true, now: () => NOW, ...options })

// ---- items 7 + 112: identity binding and caps ----------------------------------------------------------------

test('item 7: a ghost reactor never reaches the handler', () => {
	const source = mkSource()
	const handled = []
	const watcher = mkWatcher(source, handled)
	source.emit(tap({ reactor: 'ghost' }))
	assert.equal(handled.length, 0)
	watcher.stop()
})

test('item 7: a ghost chat never reaches the handler', () => {
	const source = mkSource()
	const handled = []
	const watcher = mkWatcher(source, handled)
	source.emit(tap({ key: { chat: 'not-a-chat', id: 'M1' } }))
	assert.equal(handled.length, 0)
	watcher.stop()
})

test('item 7: a control-bearing emoji never reaches the handler', () => {
	const source = mkSource()
	const handled = []
	const watcher = mkWatcher(source, handled)
	source.emit(tap({ emoji: '❤️\u001b[31m' }))
	assert.equal(handled.length, 0)
	watcher.stop()
})

test('item 112: a 100000-char emoji never reaches the handler', () => {
	const source = mkSource()
	const handled = []
	const watcher = mkWatcher(source, handled)
	source.emit(tap({ emoji: '❤️'.repeat(50_000) }))
	assert.equal(handled.length, 0)
	watcher.stop()
})

test('item 112: an oversize reactor never reaches the handler', () => {
	const source = mkSource()
	const handled = []
	const watcher = mkWatcher(source, handled)
	source.emit(tap({ reactor: `${'6'.repeat(300)}@s.whatsapp.net` }))
	assert.equal(handled.length, 0)
	watcher.stop()
})

test('item 7 control: a well-formed tap still reaches the handler', () => {
	const source = mkSource()
	const handled = []
	const watcher = mkWatcher(source, handled)
	source.emit(tap())
	assert.equal(handled.length, 1)
	assert.equal(handled[0].reactor, '628222@s.whatsapp.net')
	assert.equal(handled[0].emoji, '❤️')
	watcher.stop()
	assert.equal(source.unsubscribed, true)
})

// ---- item 8: pinned snapshot -----------------------------------------------------------------------------------

test('item 8: the handler receives the pinned identity, not the flipping getter', () => {
	const source = mkSource()
	const handled = []
	const watcher = mkWatcher(source, handled)
	let reads = 0
	const event = tap()
	Object.defineProperty(event, 'reactor', {
		get() {
			reads += 1
			return reads === 1 ? '628222@s.whatsapp.net' : '628999@s.whatsapp.net'
		}
	})
	source.emit(event)
	assert.equal(handled.length, 1)
	assert.equal(handled[0].reactor, '628222@s.whatsapp.net')
	assert.notEqual(handled[0], event)
	watcher.stop()
})

// ---- item 171: synchronous unsubscribe liveness ------------------------------------------------------------------

test('item 171: a dead unsubscribe callable is refused at construction', () => {
	const dead = new Proxy(() => {}, {
		apply() {
			throw new Error('apply boom')
		},
		getPrototypeOf() {
			throw new Error('proto boom')
		}
	})
	const source = { onReaction: () => dead }
	assert.throws(
		() => new ReactionTapWatcher(source, () => {}, { allow: () => true, now: () => NOW }),
		(err) => err instanceof KernelError && err.code === 'runtime/reaction-tap-invalid-options'
	)
})

// ---- item 172: foreign thenable adoption ---------------------------------------------------------------------------

test('item 172: a subscribe thenable returning a rejection orphans nothing', async () => {
	const orphans = []
	const onOrphan = (reason) => orphans.push(reason)
	process.on('unhandledRejection', onOrphan)
	try {
		const source = {
			onReaction: () => ({
				then(onFulfilled) {
					onFulfilled(() => {})
					return Promise.reject(new Error('foreign rejection'))
				}
			})
		}
		const watcher = new ReactionTapWatcher(source, () => {}, { allow: () => true, now: () => NOW })
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.deepEqual(orphans, [])
		watcher.stop()
	} finally {
		process.off('unhandledRejection', onOrphan)
	}
})
