// fix2298 (HB-818 addendum 3): direct-entry status content
// carrying a definitive refusal field beside lawful content
// still saved, and the refusal field was copied into the
// stored entry; error-only content saved too. The direct
// entry now judges its content like the extractor path
// (fix2194) and refuses service/invalid-request, the same
// verdict empty content already took. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const directEntry = (content) => ({
	id: 's1',
	author: '628111@s.whatsapp.net',
	timestamp: 1700000000000,
	content
})

const isInvalidRequest = (err) => err && err.code === 'service/invalid-request'

test('fix2298 control: lawful direct content still saves', () => {
	const store = makeStatusStore()
	const saved = store.saveStatus(directEntry({ conversation: 'hello', error: '' }))
	assert.equal(saved.id, 's1')
	assert.equal(store.size, 1)
	assert.deepEqual(Object.keys(store.getStatuses()[0].content).sort(), ['conversation', 'error'])
})

test('fix2298: a definitive field on direct content refuses invalid-request and stores nothing', () => {
	for (const content of [
		{ conversation: 'hello', error: 'post refused' },
		{ conversation: 'hello', acknowledged: false },
		{ error: 'post refused' },
		{ acknowledged: false }
	]) {
		const store = makeStatusStore()
		assert.throws(() => store.saveStatus(directEntry(content)), isInvalidRequest)
		assert.equal(store.size, 0)
	}
})

test('fix2298 contrast: empty direct content already refused invalid-request', () => {
	const store = makeStatusStore()
	assert.throws(() => store.saveStatus(directEntry({})), isInvalidRequest)
	assert.equal(store.size, 0)
})

test('fix2298: a throwing error getter on direct content refuses instead of escaping raw', () => {
	const content = { conversation: 'hello' }
	Object.defineProperty(content, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	const store = makeStatusStore()
	assert.throws(() => store.saveStatus(directEntry(content)), isInvalidRequest)
	assert.equal(store.size, 0)
})
