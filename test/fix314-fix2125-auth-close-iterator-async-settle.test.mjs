// fix2125 (HB-676 addendum 250): closeIterator discarded
// the iterator return() answer, so an async close that
// rejected became an unhandled rejection and a custom
// thenable was never settled. The answer is settled now,
// like the Mongo cursor close. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { useRedisAuthState } from '../dist/esm/store/auth-state.js'

const countUnhandled = async (fn) => {
	let count = 0
	const handler = () => {
		count += 1
	}
	process.on('unhandledRejection', handler)
	try {
		await fn()
		await new Promise((resolve) => setTimeout(resolve, 30))
	} finally {
		process.off('unhandledRejection', handler)
	}
	return count
}

// A key list whose walk fails on the non-string entry, so
// the walk leaves early and closeIterator runs.
const listWithClose = (close) => {
	const keys = ['auth:creds', 42, 'auth:later']
	keys[Symbol.iterator] = () => {
		let index = 0
		return {
			next: () =>
				index < keys.length ? { done: false, value: ['auth:creds', 42, 'auth:later'][index++] } : { done: true, value: undefined },
			return: close
		}
	}
	const client = {
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => keys
	}
	return useRedisAuthState(client)
}

test('fix2125: a rejecting async iterator close orphans no rejection', async () => {
	let closeCalls = 0
	const auth = listWithClose(() => {
		closeCalls += 1
		return Promise.reject(new Error('async close failed'))
	})
	const unhandled = await countUnhandled(async () => {
		await assert.rejects(() => auth.store.list(''), (err) => err.code === 'auth-state/corrupt-record')
	})
	assert.equal(closeCalls, 1)
	assert.equal(unhandled, 0)
})

test('fix2125: a thenable iterator close is settled, its returned rejection swallowed', async () => {
	let thenCalls = 0
	const auth = listWithClose(() => ({
		then: (onFulfilled) => {
			thenCalls += 1
			onFulfilled({ done: true })
			return Promise.reject(new Error('then return failed'))
		}
	}))
	const unhandled = await countUnhandled(async () => {
		await assert.rejects(() => auth.store.list(''), (err) => err.code === 'auth-state/corrupt-record')
	})
	assert.equal(thenCalls, 1, 'the thenable close was actually settled')
	assert.equal(unhandled, 0)
})

test('fix2125 control: a void and a sync-throwing close keep the walk verdict', async () => {
	for (const close of [() => undefined, () => { throw new Error('sync close failed') }]) {
		const auth = listWithClose(close)
		const unhandled = await countUnhandled(async () => {
			await assert.rejects(() => auth.store.list(''), (err) => err.code === 'auth-state/corrupt-record')
		})
		assert.equal(unhandled, 0)
	}
})
