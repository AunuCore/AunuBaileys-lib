// fix2629 (HB-1044 addendum 29): a saveGroupSenderKeyHolders
// ack inside a definitive thenable read as a durable departure
// baseline when the container stripped its definitive field
// during adoption. The container verdict is taken before
// adopt and refuses signal/store-failed like the error-only
// ack. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const SPELLINGS = [
	['error', { error: 'store unavailable' }],
	['errors', { errors: [{ message: 'store unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]

// A definitive thenable whose then() strips its own definitive
// fields before fulfilling: judging the container only after
// adoption reads a clean container and trusts the answer, so
// the verdict must be taken before adopt.
const definitiveThenable = (value, fields) => {
	const answer = {
		...fields,
		then(onFulfilled) {
			delete answer.error
			delete answer.errors
			answer.acknowledged = true
			onFulfilled(value)
		}
	}
	return answer
}

const EMPTY_SPELLINGS = [
	{ error: 0 },
	{ error: '', errors: [], acknowledged: true }
]

const emptyThenable = (value, fields) => ({
	...fields,
	then(onFulfilled) {
		onFulfilled(value)
	}
})

const GROUP = '120363000000000000@g.us'
const HOLDERS = { keyId: 1, holders: ['628222.0'] }

const setup = (ack) => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveGroupSenderKeyHolders: () => ack()
	}))
	return { inner, provider }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2629: a saveGroupSenderKeyHolders ack in a definitive ${label} thenable refuses store-failed`, async () => {
		const { inner, provider } = setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(provider.saveGroupSenderKeyHolders(GROUP, HOLDERS), (err) => err.code === 'signal/store-failed')
		assert.equal(await inner.loadGroupSenderKeyHolders(GROUP), undefined, 'no baseline landed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2629 control: empty definitive fields ${JSON.stringify(fields)} stay lawful`, async () => {
		const { provider } = setup(() => emptyThenable(undefined, fields))
		await provider.saveGroupSenderKeyHolders(GROUP, HOLDERS)
	})
}

test('fix2629 control: a plain saveGroupSenderKeyHolders ack lands the baseline', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(inner)
	await provider.saveGroupSenderKeyHolders(GROUP, HOLDERS)
	assert.deepEqual(await inner.loadGroupSenderKeyHolders(GROUP), HOLDERS)
})

test('fix2629 contrast: an error-only ack record keeps store-failed', async () => {
	const { inner, provider } = setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(provider.saveGroupSenderKeyHolders(GROUP, HOLDERS), (err) => err.code === 'signal/store-failed')
	assert.equal(await inner.loadGroupSenderKeyHolders(GROUP), undefined)
})
