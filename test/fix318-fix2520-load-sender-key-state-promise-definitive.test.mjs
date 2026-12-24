// fix2520 (HB-695 addendum 26): a lawful stored sender-key
// state inside a Promise carrying a definitive field was
// still used for the group session, because callSlot judged
// only the settled answer. The container is now judged too
// and refuses signal/store-failed like the error-only
// record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363000000000001@g.us'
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
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const setup = async () => {
	const inner = new InMemorySignalStore()
	const first = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	const keys = await inner.senderKeyStateKeys()
	assert.equal(keys.length, 1)
	const state = await inner.loadSenderKeyState(keys[0])
	assert.ok(state)
	return { inner, first, state }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2520: loadSenderKeyState in a definitive ${label} Promise refuses store-failed`, async () => {
		const { inner, first, state } = await setup()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			loadSenderKeyState: () => definitivePromise(state, fields)
		}))
		await assert.rejects(provider.createGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
		const after = await new EngineSignalProvider(inner).createGroupSession(GROUP)
		assert.equal(after.keyId, first.keyId, 'the distributed chain was not replaced')
	})
}

test('fix2520 control: a plain Promise sender-key state is served', async () => {
	const { inner, first, state } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSenderKeyState: () => Promise.resolve(state)
	}))
	assert.equal((await provider.createGroupSession(GROUP)).keyId, first.keyId)
})

test('fix2520 control: empty definitive fields on the Promise stay lawful', async () => {
	const { inner, first, state } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSenderKeyState: () => definitivePromise(state, { error: '', errors: [], acknowledged: true })
	}))
	assert.equal((await provider.createGroupSession(GROUP)).keyId, first.keyId)
})

test('fix2520 contrast: an error-only record keeps store-failed', async () => {
	const { inner, first } = await setup()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		loadSenderKeyState: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.createGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
	const after = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	assert.equal(after.keyId, first.keyId)
})
