// fix2417 (HB-1015 addendum 140): lawful Mongo documents
// whose iterator method, iterator, next function or step
// carried a definitive field still became the key
// enumeration. The list and listForTrim document walks
// now refuse corrupt-record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MongoKeyValueStore } from '../dist/esm/store/auth-state.js'

const withCarrier = (items, carrier, field = 'error', value = 'find refused') => {
	const answer = [...items]
	const method = () => {
		let index = 0
		const next = () => {
			if (index >= items.length) {
				return { done: true, value: undefined }
			}

			const step = { done: false, value: items[index] }
			index += 1
			if (carrier === 'step' && index === 1) {
				step[field] = value
			}

			return step
		}
		if (carrier === 'next') {
			next[field] = value
		}

		const iterator = { next }
		if (carrier === 'iterator') {
			iterator[field] = value
		}

		return iterator
	}
	if (carrier === 'method') {
		method[field] = value
	}

	answer[Symbol.iterator] = method
	return answer
}

const mongoWithDocs = (docs) =>
	new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 1 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => docs })
	})

const corrupt = (err) => err && err.code === 'auth-state/corrupt-record'

for (const carrier of ['method', 'iterator', 'next', 'step']) {
	test(`fix2417: Mongo list documents with a definitive ${carrier} refuse corrupt-record`, async () => {
		await assert.rejects(mongoWithDocs(withCarrier([{ _id: 'p1' }], carrier)).list(''), corrupt)
	})
}

test('fix2417: Mongo listForTrim documents with a definitive iterator or step refuse', async () => {
	await assert.rejects(mongoWithDocs(withCarrier([{ _id: 'p1' }], 'iterator', 'errors', [{ message: 'failed' }])).listForTrim('', () => true), corrupt)
	await assert.rejects(mongoWithDocs(withCarrier([{ _id: 'p1' }], 'step', 'acknowledged', false)).listForTrim('', () => true), corrupt)
})

test('fix2417 control: lawful Mongo documents still list and trim-list', async () => {
	assert.deepEqual(await mongoWithDocs([{ _id: 'p1' }]).list(''), ['p1'])
	const trim = await mongoWithDocs([{ _id: 'p1' }]).listForTrim('', () => true)
	assert.deepEqual(trim.keys, ['p1'])
	assert.equal(trim.acceptedTotal, 1)
})

test('fix2417 control: an empty definitive spelling on the documents iterator stays lawful', async () => {
	assert.deepEqual(await mongoWithDocs(withCarrier([{ _id: 'p1' }], 'iterator', 'error', [])).list(''), ['p1'])
})

test('fix2417 contrast: error-only documents already refused corrupt-record', async () => {
	await assert.rejects(mongoWithDocs({ error: 'find refused' }).list(''), corrupt)
	await assert.rejects(mongoWithDocs(Object.assign([{ _id: 'p1' }], { error: 'find refused' })).list(''), corrupt)
})
