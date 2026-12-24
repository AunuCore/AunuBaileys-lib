// fix2345 (HB-975 addendum 21): a lawful ReactionTapWatcher
// source, onReaction port, handler, options record, allow
// predicate, or clock carrying a definitive refusal field
// still constructed and subscribed. Each now refuses
// runtime/reaction-tap-invalid-options, the error-only
// verdict; empty refusal fields stay lawful on the
// function/object carriers. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'

const hasCode = (code) => (err) => err && err.code === code
const makeParts = () => ({
	source: { onReaction: () => () => {} },
	handler: () => {},
	options: { allow: () => true, now: () => 1_700_000_000_000 }
})
const build = (parts) => new ReactionTapWatcher(parts.source, parts.handler, parts.options)

test('fix2345 control: clean and empty-refusal carriers construct', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const parts = makeParts()
		Object.assign(parts.source, refusal)
		Object.assign(parts.source.onReaction, refusal)
		Object.assign(parts.handler, refusal)
		Object.assign(parts.options.allow, refusal)
		Object.assign(parts.options.now, refusal)
		const watcher = build(parts)
		assert.equal(watcher.handlerErrorCount, 0)
		watcher.stop()
	}
})

test('fix2345: definitive source, port, handler, options, allow, and clock refuse construction', () => {
	for (const refusal of [{ error: 'port failed' }, { acknowledged: false }]) {
		for (const mark of [
			(parts) => Object.assign(parts.source, refusal),
			(parts) => Object.assign(parts.source.onReaction, refusal),
			(parts) => Object.assign(parts.handler, refusal),
			(parts) => Object.assign(parts.options, refusal),
			(parts) => Object.assign(parts.options.allow, refusal),
			(parts) => Object.assign(parts.options.now, refusal)
		]) {
			const parts = makeParts()
			mark(parts)
			assert.throws(() => build(parts), hasCode('runtime/reaction-tap-invalid-options'))
		}
	}
})

test('fix2345 contrast: error-only ports keep the invalid-options verdict', () => {
	const parts = makeParts()
	parts.handler = { error: 'handler failed' }
	assert.throws(() => build(parts), hasCode('runtime/reaction-tap-invalid-options'))
})
