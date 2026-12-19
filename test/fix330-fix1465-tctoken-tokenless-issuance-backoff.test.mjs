// fix1465 (HB-1069 addendum 12): an issuance answer
// carrying no usable token (no tokens node, a token
// bound to another peer, or — after fix1439 — only an
// expired token) left no trace, so the bucket stayed
// due and every issueTcTokenIfNeeded issued a fresh
// query without bound. A completed issuance now
// records a per-peer attempt marker separate from
// senderTimestamp; the same bucket does not re-query,
// and the next bucket retries.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager, TC_TOKEN_BUCKET_SECONDS } from '../dist/esm/services/chats.js'

const NOW_S = 1_814_401_000
const BUCKET = TC_TOKEN_BUCKET_SECONDS
const PEER = '628111@s.whatsapp.net'
const OTHER = '628222@s.whatsapp.net'
const KEY = `tctoken:${PEER}`

const mkStore = () => {
	const map = new Map()
	return { map, get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v) } }
}
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })
const tokenResult = (jid, t) => iqResult([{
	tag: 'tokens', attrs: {}, content: [{
		tag: 'token',
		attrs: { jid, t: String(t), type: 'trusted_contact' },
		content: new Uint8Array([1, 2, 3, 4])
	}]
}])
const tokenlessResult = () => iqResult([])

test('fix1465: a tokenless issuance answer is not re-queried within the bucket', async () => {
	let queries = 0
	const mgr = new TcTokenManager({
		store: mkStore(),
		now: () => NOW_S * 1000,
		query: async () => { queries += 1; return tokenlessResult() }
	})
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1)
})

test('fix1465: an answer whose token binds another peer is not re-queried within the bucket', async () => {
	let queries = 0
	const mgr = new TcTokenManager({
		store: mkStore(),
		now: () => NOW_S * 1000,
		query: async () => { queries += 1; return tokenResult(OTHER, NOW_S) }
	})
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1)
	assert.equal(await mgr.readTcToken(PEER), undefined)
	assert.equal(await mgr.readTcToken(OTHER), undefined)
})

test('fix1465: an answer carrying only an expired token is not re-queried within the bucket', async () => {
	let queries = 0
	const store = mkStore()
	const mgr = new TcTokenManager({
		store,
		now: () => NOW_S * 1000,
		query: async () => { queries += 1; return tokenResult(PEER, NOW_S - 10 * BUCKET) }
	})
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1)
	const raw = JSON.parse(store.map.get(KEY))
	assert.equal(raw.token, undefined)
	assert.equal(raw.senderTimestamp, undefined)
	assert.equal(raw.issuanceAttemptTimestamp, NOW_S)
})

test('fix1465: the next bucket retries a tokenless issuance', async () => {
	let queries = 0
	let nowS = NOW_S
	const mgr = new TcTokenManager({
		store: mkStore(),
		now: () => nowS * 1000,
		query: async () => { queries += 1; return tokenlessResult() }
	})
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	nowS += BUCKET
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 2)
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 2)
})

test('fix1465: the attempt marker survives a new manager over the same store', async () => {
	let queries = 0
	const store = mkStore()
	const deps = {
		store,
		now: () => NOW_S * 1000,
		query: async () => { queries += 1; return tokenlessResult() }
	}
	assert.equal(await new TcTokenManager(deps).issueTcTokenIfNeeded(PEER), false)
	assert.equal(await new TcTokenManager(deps).issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1)
})

test('fix1465: a live backdated token does not re-query within the bucket it was issued in', async () => {
	let queries = 0
	const mgr = new TcTokenManager({
		store: mkStore(),
		now: () => NOW_S * 1000,
		query: async () => { queries += 1; return tokenResult(PEER, NOW_S - 2 * BUCKET) }
	})
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), true)
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1)
	assert.notEqual(await mgr.readTcToken(PEER), undefined)
})

test('fix1465 control: a fresh token issues once and then stays not due', async () => {
	let queries = 0
	const mgr = new TcTokenManager({
		store: mkStore(),
		now: () => NOW_S * 1000,
		query: async () => { queries += 1; return tokenResult(PEER, NOW_S) }
	})
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), true)
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1)
})

test('fix1465 control: a failed issuance query is not memoised', async () => {
	let queries = 0
	const mgr = new TcTokenManager({
		store: mkStore(),
		now: () => NOW_S * 1000,
		query: async () => {
			queries += 1
			if (queries === 1) {
				throw new Error('transient')
			}

			return tokenResult(PEER, NOW_S)
		}
	})
	await assert.rejects(mgr.issueTcTokenIfNeeded(PEER), (err) => err && err.code === 'service/send-failed')
	assert.equal(await mgr.issueTcTokenIfNeeded(PEER), true)
	assert.equal(queries, 2)
})
