// fix2406 (HB-899 addendum 24): a lawful unsubscribe
// handle answering ReactionTapWatcher subscription —
// synchronously or through the async answer — carrying a
// definitive refusal field was accepted and called at
// stop(). Each now takes the invalid-options path a
// non-function answer takes; empty refusal fields stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

const hasCode = (code) => (err) => err && err.code === code
const makeWatcher = (answer) =>
	new ReactionTapWatcher({ onReaction: () => answer }, () => {}, { allow: () => true, now: () => 1_700_000_000_000 })

test('fix2406 control: clean and empty-refusal handles construct and release at stop', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		let released = 0
		const watcher = makeWatcher(
			Object.assign(() => {
				released += 1
			}, refusal)
		)
		watcher.stop()
		assert.equal(released, 1)
		let releasedAsync = 0
		const asyncWatcher = makeWatcher(
			Promise.resolve(
				Object.assign(() => {
					releasedAsync += 1
				}, refusal)
			)
		)
		await new Promise((resolve) => setImmediate(resolve))
		asyncWatcher.stop()
		assert.equal(releasedAsync, 1)
	}
})

test('fix2406: a definitive synchronous handle refuses invalid-options and is not called', () => {
	for (const refusal of [{ error: 'unsubscribe failed' }, { acknowledged: false }, { errors: [{ message: 'unsubscribe failed' }] }]) {
		let released = 0
		assert.throws(
			() =>
				makeWatcher(
					Object.assign(() => {
						released += 1
					}, refusal)
				),
			hasCode('runtime/reaction-tap-invalid-options')
		)
		assert.equal(released, 0)
	}
})

test('fix2406: a definitive async handle stops the watcher inert and is not called', async () => {
	for (const refusal of [{ error: 'unsubscribe failed' }, { acknowledged: false }]) {
		let released = 0
		const watcher = makeWatcher(
			Promise.resolve(
				Object.assign(() => {
					released += 1
				}, refusal)
			)
		)
		await new Promise((resolve) => setImmediate(resolve))
		assert.equal(watcher.handlerErrorCount, 1)
		watcher.stop()
		assert.equal(released, 0)
	}
})

test('fix2406 contrast: a non-function answer keeps the invalid-options verdict', () => {
	assert.throws(() => makeWatcher({ error: 'unsubscribe failed' }), hasCode('runtime/reaction-tap-invalid-options'))
})
