// fix310-1688-tctoken-issuance-query-bound.test.mjs —
// HB-1069 addendum 20 (batch 3.1.0 G3 item 20): the
// issuance query await carried no bound at the manager
// boundary, so a host query that never settles parked
// the peer's single-flight entry forever. The query now
// races queryTimeoutMs; expiry is a query failure that
// is never memoised as an attempt. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const NOW_S = 1_800_000_000
const PEER = '628111@s.whatsapp.net'

const settleWithin = async (promise, ms) => {
	let settled = false
	let outcome
	promise.then(
		(value) => { settled = true; outcome = { ok: true, value } },
		(err) => { settled = true; outcome = { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' } }
	)
	await sleep(ms)
	return settled ? outcome : { ok: false, code: 'PENDING' }
}

test('fix1688: a never-settling issuance query refuses structured and frees the single-flight entry', async () => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		let queryCalls = 0
		const store = {
			map: new Map(),
			async get(key) { return this.map.get(key) },
			async set(key, value) { this.map.set(key, value) }
		}
		const manager = new TcTokenManager({
			store,
			now: () => NOW_S * 1000,
			queryTimeoutMs: 60,
			query: () => {
				queryCalls += 1
				return new Promise(() => {})
			}
		})
		const first = await settleWithin(manager.issueTcTokenIfNeeded(PEER), 400)
		assert.equal(first.ok, false, 'the parked query settles with a verdict')
		assert.equal(first.code, 'service/send-failed', 'expiry is the structured query-failure verdict')
		assert.equal(queryCalls, 1)
		const second = await settleWithin(manager.issueTcTokenIfNeeded(PEER), 400)
		assert.equal(second.code, 'service/send-failed')
		assert.equal(queryCalls, 2, 'the failed query was not memoised and the single-flight entry was freed')
	} finally {
		clearInterval(keepalive)
	}
})

test('fix1688: an invalid queryTimeoutMs refuses at construction', () => {
	const store = { async get() { return undefined }, async set() {} }
	assert.throws(
		() => new TcTokenManager({ store, queryTimeoutMs: -5 }),
		(err) => err && err.code === 'service/invalid-request'
	)
	assert.throws(
		() => new TcTokenManager({ store, queryTimeoutMs: 5, bogusKey: true }),
		(err) => err && err.code === 'service/invalid-request',
		'the new key joins the recognised deps set without opening it'
	)
})
