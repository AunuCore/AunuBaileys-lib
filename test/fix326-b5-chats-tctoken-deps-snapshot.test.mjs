// fix326-b5-chats-tctoken-deps-snapshot.test.mjs — batch 3.0.26 B5
// item 81 (HB-1004 addendum 311): the TcTokenManager
// constructor read its deps per-field without one guarded
// snapshot — a throwing store getter escaped raw and a
// flipping query getter split validation from assignment.
// Trials fail without the fix; controls pin healthy deps.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const PEER = '628111@s.whatsapp.net'
const NOW_S = 1_700_000_000
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeStore = () => {
	const entries = new Map()
	return {
		entries,
		get: async (key) => entries.get(key),
		set: async (key, value) => entries.set(key, value)
	}
}

const issuanceResult = () =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S), jid: PEER }, new Uint8Array([1]))])])

test('item 81: a throwing store getter takes the structured refusal', () => {
	const deps = {}
	Object.defineProperty(deps, 'store', {
		enumerable: true,
		get() {
			throw new Error('store boom')
		}
	})
	assert.throws(() => new TcTokenManager(deps), hasCode('service/invalid-request'))
})

test('item 81: a flipping query getter cannot split validation from assignment', async () => {
	const store = makeStore()
	let reads = 0
	const deps = { store, now: () => NOW_S * 1000 }
	Object.defineProperty(deps, 'query', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1 ? async () => issuanceResult() : 42
		}
	})
	const manager = new TcTokenManager(deps)
	assert.equal(reads, 1, 'the slot is read exactly once')
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), true, 'the validated query is the one that runs')
})

test('item 81 control: healthy deps construct and issue', async () => {
	const store = makeStore()
	let queries = 0
	const manager = new TcTokenManager({
		store,
		now: () => NOW_S * 1000,
		query: async () => {
			queries += 1
			return issuanceResult()
		}
	})
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), true)
	assert.equal(queries, 1)
	assert.equal((await manager.readTcToken(PEER)).timestamp, NOW_S)
})
