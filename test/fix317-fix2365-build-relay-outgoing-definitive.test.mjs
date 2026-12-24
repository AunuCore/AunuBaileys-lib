// fix2365 (HB-502 addendum 2): buildOutgoing/relayOutgoing
// options and relay proto bytes carrying the definitive
// failure fields were still built/relayed although the
// options/bytes read was stated failed. They now refuse
// invalid-options / empty-message, the verdicts the
// error-only forms already earn. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'

const withFields = (value, fields) => Object.assign(value, fields)
const lawfulBytes = () => buildOutgoing({ text: 'hi' }).protoBytes

test('fix2365 control: lawful options and bytes build and relay', () => {
	assert.equal(buildOutgoing({ text: 'hi' }, {}).protoBytes.length, 4)
	assert.equal(relayOutgoing(lawfulBytes(), {}).protoBytes.length, 4)
	// An empty error states nothing in this domain.
	assert.equal(buildOutgoing({ text: 'hi' }, { error: '' }).protoBytes.length, 4)
})

for (const [label, run, code] of [
	['build options with an error field', () => buildOutgoing({ text: 'hi' }, { error: 'options read failed' }), 'content/invalid-options'],
	['build options with acknowledged false', () => buildOutgoing({ text: 'hi' }, { acknowledged: false }), 'content/invalid-options'],
	['relay bytes with an error field', () => relayOutgoing(withFields(lawfulBytes(), { error: 'bytes read failed' })), 'content/empty-message'],
	['relay bytes with acknowledged false', () => relayOutgoing(withFields(lawfulBytes(), { acknowledged: false })), 'content/empty-message'],
	['relay options with an error field', () => relayOutgoing(lawfulBytes(), { error: 'options read failed' }), 'content/invalid-options'],
	['relay options with acknowledged false', () => relayOutgoing(lawfulBytes(), { acknowledged: false }), 'content/invalid-options']
]) {
	test(`fix2365: ${label} refuses ${code}`, () => {
		assert.throws(run, (err) => err.code === code)
	})
}

test('fix2365: build options with a throwing error accessor refuses invalid-options', () => {
	const options = {}
	Object.defineProperty(options, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	assert.throws(() => buildOutgoing({ text: 'hi' }, options), (err) => err.code === 'content/invalid-options')
})

test('fix2365 contrast: error-only relay bytes refuse empty-message', () => {
	assert.throws(() => relayOutgoing({ error: 'bytes read failed' }), (err) => err.code === 'content/empty-message')
})

test('fix2365 control: build options with error 0 stay lawful (canonical empty spelling, fix2488)', () => {
	assert.ok(buildOutgoing({ text: 'hi' }, { error: 0 }))
})
