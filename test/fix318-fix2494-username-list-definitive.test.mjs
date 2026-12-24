// fix2494 (HB-795 addendum 167): a lawful username
// list node / content array / user child / attrs record
// carrying a definitive refusal field still parsed into
// lookup results. Node and content layers now refuse
// username/invalid-response, user and attrs layers skip
// their entry; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseUsernameList } from '../dist/esm/services/username.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)
const user = (refusal = {}) => ({
	tag: 'user',
	attrs: { jid: '628111@s.whatsapp.net' },
	content: [{ tag: 'contact', attrs: { username: 'aunu.name', pin: '1234' } }],
	...refusal
})
const list = (refusal = {}) => ({ tag: 'list', attrs: {}, content: [user()], ...refusal })
const expected = [{ jid: '628111@s.whatsapp.net', username: 'aunu.name', pin: '1234' }]

test('fix2494 control: clean and empty-refusal layers parse the lookup', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		assert.deepEqual(parseUsernameList(list(refusal)), expected)
		assert.deepEqual(parseUsernameList({ tag: 'list', attrs: {}, content: withFields([user()], refusal) }), expected)
		assert.deepEqual(parseUsernameList({ tag: 'list', attrs: {}, content: [user(refusal)] }), expected)
		const marked = user()
		marked.attrs = { ...marked.attrs, ...refusal }
		assert.deepEqual(parseUsernameList({ tag: 'list', attrs: {}, content: [marked] }), expected)
	}
})

test('fix2494: a definitive list node or content array refuses invalid-response', () => {
	for (const refusal of [{ error: 'reply read failed' }, { acknowledged: false }, { errors: [{ message: 'reply read failed' }] }]) {
		assert.throws(() => parseUsernameList(list(refusal)), hasCode('username/invalid-response'))
		assert.throws(
			() => parseUsernameList({ tag: 'list', attrs: {}, content: withFields([user()], refusal) }),
			hasCode('username/invalid-response')
		)
	}
})

test('fix2494: a definitive user child or attrs record skips its entry', () => {
	for (const refusal of [{ error: 'reply read failed' }, { acknowledged: false }, { errors: [{ message: 'reply read failed' }] }]) {
		assert.deepEqual(parseUsernameList({ tag: 'list', attrs: {}, content: [user(refusal)] }), [])
		const marked = user()
		marked.attrs = { ...marked.attrs, ...refusal }
		assert.deepEqual(parseUsernameList({ tag: 'list', attrs: {}, content: [marked] }), [])
		const contactMarked = user()
		contactMarked.content = [{ tag: 'contact', attrs: { username: 'aunu.name', pin: '1234', ...refusal } }]
		assert.deepEqual(parseUsernameList({ tag: 'list', attrs: {}, content: [contactMarked] }), [])
	}
})

test('fix2494 contrast: an error-only node keeps the invalid-response verdict', () => {
	assert.throws(() => parseUsernameList({ error: 'reply read failed' }), hasCode('username/invalid-response'))
})
