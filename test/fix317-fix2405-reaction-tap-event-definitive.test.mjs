// fix2405 (HB-676 addendum 268): a lawful reaction tap
// event — or its key record — carrying a definitive
// refusal field was forwarded to the host handler. Each
// now drops like a malformed event (handled=0), the
// error-only outcome; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

const NOW = 1_700_000_000_000
const makeEvent = () => ({
	key: { chat: '123@g.us', id: 'TARGET' },
	emoji: '\u{1F600}',
	reactor: '628111@s.whatsapp.net',
	timestampMs: NOW
})
const runTap = (event) => {
	let emit
	let released = 0
	const handled = []
	const watcher = new ReactionTapWatcher(
		{
			onReaction: (handler) => {
				emit = handler
				return () => {
					released += 1
				}
			}
		},
		(tap) => {
			handled.push(tap)
		},
		{ allow: () => true, now: () => NOW }
	)
	emit(event)
	watcher.stop()
	return { handled: handled.length, released }
}

test('fix2405 control: clean and empty-refusal taps still reach the handler', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const event = makeEvent()
		Object.assign(event, refusal)
		Object.assign(event.key, refusal)
		assert.deepEqual(runTap(event), { handled: 1, released: 1 })
	}
})

test('fix2405: a definitive event or key drops silently', () => {
	for (const refusal of [{ error: 'tap failed' }, { acknowledged: false }, { errors: [{ message: 'tap failed' }] }]) {
		const event = makeEvent()
		Object.assign(event, refusal)
		assert.deepEqual(runTap(event), { handled: 0, released: 1 })
		const keyed = makeEvent()
		Object.assign(keyed.key, refusal)
		assert.deepEqual(runTap(keyed), { handled: 0, released: 1 })
	}
})

test('fix2405 contrast: an error-only event keeps the silent drop', () => {
	assert.deepEqual(runTap({ error: 'tap failed' }), { handled: 0, released: 1 })
})
