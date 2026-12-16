// Fix 3.0.25 COORD16 regression tests — HB-676
// addendum 147 (item 422): fetchStatuses walked the host
// iterator manually and never called return(), so a host
// generator's finally cleanup never ran on the cap break
// or a throwing next(). The walk now closes the iterator
// best-effort whenever it leaves before done. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const AUTHOR = '628111@s.whatsapp.net'
const BASE = 1_700_000_000_000

const message = (id, timestamp) => ({
	chatId: 'status@broadcast',
	id,
	from: AUTHOR,
	timestamp,
	content: { text: `post ${id}` }
})

test('HB-676 add. 147: the batch-cap break closes the host generator', () => {
	const store = makeStatusStore({ maxEntries: 100_000 })
	let pulled = 0
	let finallyRan = false
	function* messages() {
		try {
			for (let index = 0; index < 10_005; index += 1) {
				pulled += 1
				yield message(`s${index}`, BASE + index)
			}
		} finally {
			finallyRan = true
		}
	}

	const fetched = store.fetchStatuses(messages())
	assert.equal(fetched.length, 10_000)
	assert.equal(pulled, 10_000, 'the generator was not pulled past the batch cap')
	assert.equal(finallyRan, true, 'the generator finally ran through return()')
})

test('HB-676 add. 147: a throwing next() still closes the iterator', () => {
	const store = makeStatusStore()
	let returnCalled = false
	let pulls = 0
	const hostile = {
		[Symbol.iterator]() {
			return {
				next() {
					pulls += 1
					if (pulls <= 2) {
						return { done: false, value: message(`s${pulls}`, BASE + pulls) }
					}

					throw new Error('host iterator failed')
				},
				return() {
					returnCalled = true
					return { done: true }
				}
			}
		}
	}

	const fetched = store.fetchStatuses(hostile)
	assert.equal(fetched.length, 2, 'what was saved before the throw stays')
	assert.equal(returnCalled, true, 'return() ran after next() threw')
})

test('HB-676 add. 147: a malformed step closes the iterator', () => {
	const store = makeStatusStore()
	let returnCalled = false
	const malformed = {
		[Symbol.iterator]() {
			return {
				next() {
					return null
				},
				return() {
					returnCalled = true
					return { done: true }
				}
			}
		}
	}

	assert.deepEqual(store.fetchStatuses(malformed), [])
	assert.equal(returnCalled, true)
})

test('HB-676 add. 147: a throwing return() does not replace the walk verdict', () => {
	const store = makeStatusStore()
	let pulls = 0
	const hostile = {
		[Symbol.iterator]() {
			return {
				next() {
					pulls += 1
					if (pulls <= 1) {
						return { done: false, value: message('s1', BASE + 1) }
					}

					throw new Error('host iterator failed')
				},
				return() {
					throw new Error('host close failed')
				}
			}
		}
	}

	const fetched = store.fetchStatuses(hostile)
	assert.equal(fetched.length, 1, 'the saved entry survives a throwing close')
})

test('HB-676 add. 147 control: a naturally exhausted iterator is not closed again', () => {
	const store = makeStatusStore()
	let returnCalls = 0
	let finallyRan = false
	function* messages() {
		try {
			for (let index = 0; index < 5; index += 1) {
				yield message(`s${index}`, BASE + index)
			}
		} finally {
			finallyRan = true
		}
	}

	const iterable = {
		[Symbol.iterator]() {
			const inner = messages()
			return {
				next: () => inner.next(),
				return: () => {
					returnCalls += 1
					return inner.return()
				}
			}
		}
	}

	const fetched = store.fetchStatuses(iterable)
	assert.equal(fetched.length, 5)
	assert.equal(finallyRan, true, 'natural completion runs the finally')
	assert.equal(returnCalls, 0, 'done already closed the walk')
})
