// fix324-store-callbackend-return.test.mjs — Batch 3.0.24
// regression tests (group F, store/auth/migration):
// - HB-1004 add. 264: callBackend probed the backend answer's
//   `then` for readability, then returned it raw — the async
//   return re-assimilated the answer, reading `then` again
//   outside the wrap. An answer whose `then` read cleanly
//   for the probe but threw on the return assimilation
//   escaped as a raw TypeError past backend-failed. The
//   return is now assimilated inside the wrap.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		return true
	})
}

test('HB-1004 add.264: a backend answer flipping on the return assimilation takes backend-failed', async () => {
	let thenReads = 0
	const answer = {}
	Object.defineProperty(answer, 'then', {
		get() {
			thenReads += 1
			// Reads 1-2 (settlement + readability probe) answer
			// a non-function; the return assimilation's read
			// throws.
			if (thenReads >= 3) {
				throw new TypeError('then flipped')
			}

			return undefined
		}
	})
	const backend = {
		get: () => Promise.resolve(answer),
		set: async () => undefined,
		delete: async () => undefined,
		list: async () => []
	}
	const auth = makeAuthStateFromStore(backend)
	await rejectsWithCode(auth.credsStore.load(), 'auth-state/backend-failed')
})

test('HB-1004 add.264: control — a healthy backend still loads', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	assert.equal(await auth.credsStore.load(), undefined)
})
