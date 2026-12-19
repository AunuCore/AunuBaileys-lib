// fix1439 (HB-1069 addendum 11): the tc-token store
// accepted a token whose timestamp was already outside
// the four-bucket live window, reported success for a
// token that could never attach, and wrote its old
// timestamp over a newer preserved senderTimestamp —
// so issuance fell due again on every call. The store
// now refuses a non-live timestamp (the addendum-5
// attach domain) and never regresses senderTimestamp.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager, TC_TOKEN_BUCKET_SECONDS } from '../dist/esm/services/chats.js'

const NOW_S = 1_814_401_000
const BUCKET = TC_TOKEN_BUCKET_SECONDS
const LIVE_FLOOR = (Math.floor(NOW_S / BUCKET) - 3) * BUCKET
const EXPIRED_T = NOW_S - 10 * BUCKET
const PEER = '628111@s.whatsapp.net'
const KEY = `tctoken:${PEER}`

const mkStore = () => {
	const map = new Map()
	return { map, get: async (k) => map.get(k), set: async (k, v) => { map.set(k, v) } }
}
const tokenResult = (t) => ({
	tag: 'iq', attrs: { type: 'result' },
	content: [{
		tag: 'tokens', attrs: {}, content: [{
			tag: 'token',
			attrs: { jid: PEER, t: String(t), type: 'trusted_contact' },
			content: new Uint8Array([1, 2, 3, 4])
		}]
	}]
})
const rawEntry = (store) => JSON.parse(store.map.get(KEY))

test('fix1439: an expired token is refused and the preserved senderTimestamp does not regress', async () => {
	const store = mkStore()
	// The post-clear entry shape: the expiry clear kept a
	// fresh senderTimestamp and dropped the timestamp, so
	// the newer-wins gate has nothing to compare against.
	store.map.set(KEY, JSON.stringify({ senderTimestamp: NOW_S }))
	const mgr = new TcTokenManager({ store, now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(EXPIRED_T), PEER), false)
	assert.equal(await mgr.readTcToken(PEER), undefined)
	assert.equal(rawEntry(store).senderTimestamp, NOW_S)
	assert.equal(rawEntry(store).token, undefined)
})

test('fix1439: an expired token with no prior entry stores nothing', async () => {
	const store = mkStore()
	const mgr = new TcTokenManager({ store, now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(EXPIRED_T), PEER), false)
	assert.equal(await mgr.readTcToken(PEER), undefined)
	assert.equal(store.map.has(KEY), false)
})

test('fix1439: the live-window boundary is exact', async () => {
	const mgr = new TcTokenManager({ store: mkStore(), now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(LIVE_FLOOR - 1), PEER), false)
	assert.equal(await mgr.readTcToken(PEER), undefined)
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(LIVE_FLOOR), PEER), true)
	const entry = await mgr.readTcToken(PEER)
	assert.notEqual(entry, undefined)
	assert.equal(entry.timestamp, LIVE_FLOOR)
})

test('fix1439: storing a live token never regresses a newer senderTimestamp', async () => {
	const store = mkStore()
	store.map.set(KEY, JSON.stringify({ token: 'CQk=', timestamp: NOW_S - 1000, senderTimestamp: NOW_S }))
	const mgr = new TcTokenManager({ store, now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(NOW_S - 500), PEER), true)
	assert.equal(rawEntry(store).timestamp, NOW_S - 500)
	assert.equal(rawEntry(store).senderTimestamp, NOW_S)
	const entry = await mgr.readTcToken(PEER)
	assert.equal(entry.timestamp, NOW_S - 500)
	assert.equal(entry.senderTimestamp, NOW_S)
})

test('fix1439 control: a fresh token still stores and advances senderTimestamp', async () => {
	const store = mkStore()
	const mgr = new TcTokenManager({ store, now: () => NOW_S * 1000 })
	assert.equal(await mgr.storeTcTokenFromResult(tokenResult(NOW_S), PEER), true)
	assert.equal(rawEntry(store).senderTimestamp, NOW_S)
	const entry = await mgr.readTcToken(PEER)
	assert.equal(entry.timestamp, NOW_S)
})
