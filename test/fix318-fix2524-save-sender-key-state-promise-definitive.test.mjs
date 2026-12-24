// fix2524 (HB-1015 addendum 156): a saveSenderKeyState
// write ack inside a Promise carrying a definitive field
// read as stored and a new group session issued over a
// chain the store declared failed to write, because
// callSlot judged only the settled ack. The container is
// now judged too and refuses signal/store-failed like the
// error-only ack record. Fully offline.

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

for (const [label, fields] of SPELLINGS) {
	test(`fix2524: a saveSenderKeyState ack in a definitive ${label} Promise refuses the mint`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			saveSenderKeyState: () => definitivePromise(undefined, fields)
		}))
		await assert.rejects(provider.createGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await inner.senderKeyStateKeys(), [], 'no chain landed')
	})
}

test('fix2524 control: a plain Promise write ack stores the chain', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveSenderKeyState: (stateKey, state) => inner.saveSenderKeyState(stateKey, state)
	}))
	const first = await provider.createGroupSession(GROUP)
	const second = await new EngineSignalProvider(inner).createGroupSession(GROUP)
	assert.equal(second.keyId, first.keyId)
})

test('fix2524 control: empty definitive fields on the Promise stay lawful', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveSenderKeyState: (stateKey, state) => {
			void inner.saveSenderKeyState(stateKey, state)
			return definitivePromise(undefined, { error: '', errors: [], acknowledged: true })
		}
	}))
	const first = await provider.createGroupSession(GROUP)
	assert.ok(first.keyId)
	assert.equal((await inner.senderKeyStateKeys()).length, 1)
})

test('fix2524 contrast: an error-only ack record keeps store-failed', async () => {
	const inner = new InMemorySignalStore()
	const provider = new EngineSignalProvider(wrapStore(inner, {
		saveSenderKeyState: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(provider.createGroupSession(GROUP), (err) => err.code === 'signal/store-failed')
	assert.deepEqual(await inner.senderKeyStateKeys(), [])
})
