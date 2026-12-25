// fix2597 (HB-695 addendum 27): a lawful retired sender-key id
// list inside a definitive thenable was trusted and the group
// rotation proceeded to a fresh key id when the container
// stripped its definitive field during adoption. The container
// verdict is now taken before adopt and refuses
// signal/store-failed like a definitive array answer. Fully
// offline.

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
// adoption (the old callSlot order) reads a clean container and
// trusts the answer, so the verdict must be taken before adopt.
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

const setup = async (loadRetiredSenderKeyIds) => {
	const inner = new InMemorySignalStore()
	const created = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadRetiredSenderKeyIds: () => loadRetiredSenderKeyIds([])
	}))
	return { provider, created }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2597: a retired-id list in a definitive ${label} thenable refuses store-failed`, async () => {
		const { provider } = await setup((ids) => definitiveThenable(ids, fields))
		await assert.rejects(provider.rotateGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2597 control: empty definitive fields ${JSON.stringify(fields)} still rotate`, async () => {
		const { provider, created } = await setup((ids) => emptyThenable(ids, fields))
		const rotated = await provider.rotateGroupSession(GROUP)
		assert.notEqual(rotated.keyId, created.keyId)
	})
}

test('fix2597 control: a plain retired-id list still rotates', async () => {
	const { provider, created } = await setup((ids) => Promise.resolve(ids))
	const rotated = await provider.rotateGroupSession(GROUP)
	assert.notEqual(rotated.keyId, created.keyId)
})

test('fix2597 contrast: a definitive array answer keeps store-failed', async () => {
	const { provider } = await setup((ids) => {
		ids.error = 'store unavailable'
		return Promise.resolve(ids)
	})
	await assert.rejects(provider.rotateGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
})
