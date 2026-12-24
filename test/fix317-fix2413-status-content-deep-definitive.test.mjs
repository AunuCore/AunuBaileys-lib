// fix2413 (HB-818 addendum 5): lawful status content
// whose nested record, array or bytes carried a definitive
// field was stored and extracted with the refusal field
// copied in; only the top content record was judged. The
// recursive copy now judges every node: a direct save
// refuses service/invalid-request and extraction answers
// no entry. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'

const AUTHOR = '628111@s.whatsapp.net'

const directEntry = (content) => ({ id: 's1', author: AUTHOR, timestamp: 1700000000000, content })

const storedMessage = (content) => ({
	chatId: 'status@broadcast',
	id: 's1',
	from: AUTHOR,
	timestamp: 1700000000000,
	content
})

const definitiveContents = [
	['nested record', () => ({ conversation: 'hello', nested: { text: 'hi', error: 'fetch refused' } })],
	['nested array', () => ({ conversation: 'hello', list: Object.assign(['a'], { acknowledged: false }) })],
	['nested array entry', () => ({ conversation: 'hello', list: [{ text: 'hi', errors: [{ message: 'failed' }] }] })],
	[
		'nested bytes',
		() => {
			const bytes = new Uint8Array([1, 2, 3])
			bytes.error = 'fetch refused'
			return { conversation: 'hello', media: bytes }
		}
	]
]

for (const [label, makeContent] of definitiveContents) {
	test(`fix2413: a direct save with definitive ${label} refuses service/invalid-request`, () => {
		const store = makeStatusStore()
		assert.throws(() => store.saveStatus(directEntry(makeContent())), (err) => err.code === 'service/invalid-request')
		assert.equal(store.size, 0)
	})

	test(`fix2413: extraction with definitive ${label} answers no entry`, () => {
		assert.equal(extractStatusEntry(storedMessage(makeContent())), undefined)
		const store = makeStatusStore()
		assert.equal(store.saveStatus(storedMessage(makeContent())), undefined)
		assert.equal(store.size, 0)
	})
}

test('fix2413 control: lawful nested content still saves and extracts', () => {
	const content = { conversation: 'hello', nested: { text: 'hi' }, list: ['a'], media: new Uint8Array([1, 2, 3]) }
	const store = makeStatusStore()
	assert.equal(store.saveStatus(directEntry(content)).id, 's1')
	assert.equal(store.size, 1)
	assert.equal(extractStatusEntry(storedMessage(content)).id, 's1')
})

test('fix2413 control: empty definitive spellings on nested nodes stay lawful', () => {
	const store = makeStatusStore()
	const saved = store.saveStatus(directEntry({ conversation: 'hello', nested: { text: 'hi', error: 0 }, list: Object.assign(['a'], { errors: [] }) }))
	assert.equal(saved.id, 's1')
	assert.equal(store.size, 1)
})

test('fix2413 contrast: empty and error-only content keep their verdicts', () => {
	const store = makeStatusStore()
	assert.throws(() => store.saveStatus(directEntry({})), (err) => err.code === 'service/invalid-request')
	assert.throws(() => store.saveStatus(directEntry({ error: 'fetch refused' })), (err) => err.code === 'service/invalid-request')
	assert.equal(extractStatusEntry(storedMessage({ error: 'fetch refused' })), undefined)
	assert.equal(store.size, 0)
})
