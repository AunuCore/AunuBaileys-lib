// fix2426 (HB-833 addendum 1): lawful AntiDeleteWatcher
// wiring — the messages service, the handler or the
// options — carrying the definitive failure fields was
// still installed, although the material stated failure.
// Each carrier now takes the anti-delete-invalid-options
// verdict malformed wiring already takes there, and no
// hook is installed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AntiDeleteWatcher } from '../dist/esm/services/anti-delete.js'

const FIELD_VARIANTS = [
	['an error field', { error: 'read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['read failed'] }]
]
const LEGACY_VARIANTS = [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]
const withFields = (value, fields) => Object.assign(value, fields)
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

const makeMessages = () => ({ onContent: undefined })
const makeHandler = () => () => {}
const makeOptions = () => ({})

test('fix2426 control: lawful wiring installs a watcher', () => {
	const messages = makeMessages()
	const watcher = new AntiDeleteWatcher(messages, makeHandler(), makeOptions())
	assert.equal(watcher.size, 0)
	assert.equal(typeof messages.onContent, 'function')
	watcher.stop()
	assert.equal(messages.onContent, undefined)
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2426: a messages service with ${label} is refused`, () => {
		const messages = withFields(makeMessages(), fields)
		expectCode('runtime/anti-delete-invalid-options', () => new AntiDeleteWatcher(messages, makeHandler(), makeOptions()))
		assert.equal(messages.onContent, undefined)
	})

	test(`fix2426: a handler with ${label} is refused`, () => {
		const messages = makeMessages()
		expectCode('runtime/anti-delete-invalid-options', () => new AntiDeleteWatcher(messages, withFields(makeHandler(), fields), makeOptions()))
		assert.equal(messages.onContent, undefined)
	})

	test(`fix2426: options with ${label} are refused`, () => {
		const messages = makeMessages()
		expectCode('runtime/anti-delete-invalid-options', () => new AntiDeleteWatcher(messages, makeHandler(), withFields(makeOptions(), fields)))
		assert.equal(messages.onContent, undefined)
	})
}

test('fix2426 contrast: an error-only handler is refused', () => {
	expectCode('runtime/anti-delete-invalid-options', () => new AntiDeleteWatcher(makeMessages(), { error: 'handler read failed' }, makeOptions()))
})

test('fix2426 legacy: empty failure spellings still install', () => {
	for (const fields of LEGACY_VARIANTS) {
		const messages = withFields(makeMessages(), fields)
		const watcher = new AntiDeleteWatcher(messages, withFields(makeHandler(), fields), withFields(makeOptions(), fields))
		assert.equal(watcher.size, 0)
		watcher.stop()
	}
})

test('fix2426 no-data: an unreadable error field does not judge the options', () => {
	const options = makeOptions()
	Object.defineProperty(options, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	const watcher = new AntiDeleteWatcher(makeMessages(), makeHandler(), options)
	assert.equal(watcher.size, 0)
	watcher.stop()
})
