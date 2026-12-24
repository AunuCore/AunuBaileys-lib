// fix2481 (HB-694 addendum 2): a lawful stored record
// carrying definitive failure fields — on the record,
// its content, a nested image, thumbnail bytes, or a
// mentioned array — was still filed and read back with
// the refusal copied in. Every stored node now refuses
// messages/invalid-input; empty refusal fields stay
// lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryMessageStore } from '../dist/esm/services/messages.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)
const CHAT = '628111@s.whatsapp.net'

const recordOf = (content) => ({
	id: 'MSG1',
	chatId: CHAT,
	from: CHAT,
	fromMe: true,
	timestamp: 1700000000000,
	content
})

const imageContent = (refusal, at) => {
	const thumbnail = at === 'thumbnail' ? withFields(new Uint8Array([1, 2]), refusal) : new Uint8Array([1, 2])
	const mentioned = at === 'mentioned' ? withFields(['628222@s.whatsapp.net'], refusal) : ['628222@s.whatsapp.net']
	const image = { caption: 'halo', thumbnail, mentioned, ...(at === 'image' ? refusal : {}) }
	return { image, ...(at === 'content' ? refusal : {}) }
}

test('fix2481 control: clean and empty-refusal records file and read back', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const store = new MemoryMessageStore()
		store.upsert(CHAT, { ...recordOf(imageContent(refusal, 'image')), ...refusal })
		const got = store.get(CHAT, 'MSG1')
		assert.equal(got.id, 'MSG1')
		assert.equal(got.content.image.caption, 'halo')
		assert.deepEqual([...got.content.image.thumbnail], [1, 2])
		assert.deepEqual(got.content.image.mentioned, ['628222@s.whatsapp.net'])
	}
})

test('fix2481: a definitive node at any depth refuses messages/invalid-input and files nothing', () => {
	for (const refusal of [{ error: 'store read failed' }, { acknowledged: false }, { errors: [{ message: 'store read failed' }] }]) {
		for (const at of ['record', 'content', 'image', 'thumbnail', 'mentioned']) {
			const store = new MemoryMessageStore()
			const record = recordOf(imageContent(refusal, at))
			if (at === 'record') {
				Object.assign(record, refusal)
			}

			assert.throws(() => store.upsert(CHAT, record), hasCode('messages/invalid-input'), at)
			assert.equal(store.get(CHAT, 'MSG1'), undefined, at)
		}
	}
})

test('fix2481 contrast: an error-only record refuses messages/invalid-input', () => {
	const store = new MemoryMessageStore()
	assert.throws(() => store.upsert(CHAT, { error: 'store read failed' }), hasCode('messages/invalid-input'))
})
