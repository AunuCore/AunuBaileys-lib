// fix2126 (HB-676 addendum 251): the fetchStatuses close
// adopted its answer through Promise.resolve, which
// discards whatever then() itself returns — a thenable
// close whose then() handed back a rejected promise
// orphaned that rejection. The answer is settled now.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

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

const message = (id) => ({
	chatId: 'status@broadcast',
	id,
	from: '628111@s.whatsapp.net',
	timestamp: 1_700_000_000_000,
	content: { text: `post ${id}` }
})

// One good entry, then next() throws: the walk leaves early
// and the iterator close runs.
const fetchWithClose = (close) => {
	const store = makeStatusStore()
	let pulls = 0
	const hostile = {
		[Symbol.iterator]() {
			return {
				next() {
					pulls += 1
					if (pulls <= 1) return { done: false, value: message('s1') }
					throw new Error('host iterator failed')
				},
				return: close
			}
		}
	}
	return store.fetchStatuses(hostile)
}

test('fix2126: a thenable close returning a rejection orphans nothing', async () => {
	let thenCalls = 0
	let fetched
	const unhandled = await countUnhandled(async () => {
		fetched = fetchWithClose(() => ({
			then: (onFulfilled) => {
				thenCalls += 1
				onFulfilled({ done: true })
				return Promise.reject(new Error('then return failed'))
			}
		}))
	})
	assert.equal(fetched.length, 1)
	assert.equal(thenCalls, 1)
	assert.equal(unhandled, 0)
})

test('fix2126 control: void and rejected-promise closes orphan nothing', async () => {
	for (const close of [() => undefined, () => Promise.reject(new Error('async close failed'))]) {
		let fetched
		const unhandled = await countUnhandled(async () => {
			fetched = fetchWithClose(close)
		})
		assert.equal(fetched.length, 1)
		assert.equal(unhandled, 0)
	}
})
