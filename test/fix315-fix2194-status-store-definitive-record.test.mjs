// fix2194 (HB-818 addendum 2): a stored status message, its
// content, or a fetch batch array carrying a definitive
// field beside lawful material still extracted and saved
// as a status post its owner declared failed. Extraction
// now answers no post and a definitive batch saves nothing.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'

const post = (overrides = {}) => ({
	chatId: 'status@broadcast',
	id: 's1',
	from: '628111@s.whatsapp.net',
	timestamp: 1700000000000,
	content: { conversation: 'hello' },
	...overrides
})

test('fix2194 control: a lawful status post still extracts, fetches and saves', () => {
	const entry = extractStatusEntry(post())
	assert.equal(entry.id, 's1')
	assert.equal(entry.author, '628111@s.whatsapp.net')

	const store = makeStatusStore()
	assert.equal(store.fetchStatuses([post()]).length, 1)
	assert.equal(store.size, 1)
})

test('fix2194: a definitive field on the message record extracts to no post', () => {
	for (const message of [post({ error: 'post refused' }), post({ acknowledged: false })]) {
		assert.equal(extractStatusEntry(message), undefined)
		const store = makeStatusStore()
		assert.deepEqual(store.fetchStatuses([message]), [])
		assert.equal(store.size, 0)
	}
})

test('fix2194: a definitive field on the content object extracts to no post', () => {
	const message = post({ content: { conversation: 'hello', error: 'post refused' } })
	assert.equal(extractStatusEntry(message), undefined)
})

test('fix2194: a definitive field on the fetch batch array saves nothing', () => {
	for (const batch of [
		Object.assign([post()], { error: 'fetch refused' }),
		Object.assign([post()], { acknowledged: false })
	]) {
		const store = makeStatusStore()
		assert.deepEqual(store.fetchStatuses(batch), [])
		assert.equal(store.size, 0)
	}
})

test('fix2194 contrast: an error-only message already extracted to no post', () => {
	assert.equal(extractStatusEntry({ error: 'post refused' }), undefined)
	const store = makeStatusStore()
	assert.deepEqual(store.fetchStatuses([{ error: 'post refused' }]), [])
	assert.equal(store.size, 0)
})
