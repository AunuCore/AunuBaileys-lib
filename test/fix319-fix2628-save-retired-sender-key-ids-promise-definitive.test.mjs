// fix2628 (HB-695 addendum 28): a saveRetiredSenderKeyIds ack
// inside a definitive thenable read as a durable retired list
// and the group rotation proceeded when the container
// stripped its definitive field during adoption. The
// container verdict is taken before adopt and refuses
// signal/store-failed like the error-only ack. Fully offline.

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

const setup = async (refusedAck) => {
	const inner = new InMemorySignalStore()
	let refuse = false
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveRetiredSenderKeyIds: (...args) => (refuse ? refusedAck() : inner.saveRetiredSenderKeyIds(...args))
	}))
	const created = await provider.createGroupSession(GROUP)
	refuse = true
	return { provider, created }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2628: a saveRetiredSenderKeyIds ack in a definitive ${label} thenable refuses the rotation`, async () => {
		const { provider } = await setup(() => definitiveThenable(undefined, fields))
		await assert.rejects(provider.rotateGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2628 control: empty definitive fields ${JSON.stringify(fields)} still rotate`, async () => {
		const { provider, created } = await setup(() => emptyThenable(undefined, fields))
		const rotated = await provider.rotateGroupSession(GROUP)
		assert.ok(rotated.keyId)
		assert.notEqual(rotated.keyId, created.keyId)
	})
}

test('fix2628 control: a plain saveRetiredSenderKeyIds ack still rotates', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const created = await provider.createGroupSession(GROUP)
	const rotated = await provider.rotateGroupSession(GROUP)
	assert.notEqual(rotated.keyId, created.keyId)
})

test('fix2628 contrast: an error-only ack record keeps store-failed', async () => {
	const { provider } = await setup(async () => ({ error: 'store unavailable' }))
	await assert.rejects(provider.rotateGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
})
