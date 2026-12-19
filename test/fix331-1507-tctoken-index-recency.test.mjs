// fix331-1507 — HB-1069 addendum 15: the tc-token index
// never refreshed recency on a hit — an active peer
// stayed at its first-stored slot and was evicted after
// 4,096 later peers while its token kept refreshing, so
// the sentinel sweep never saw the orphaned entry.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager, MAX_TC_TOKEN_INDEX_ENTRIES } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const ACTIVE = '628111@s.whatsapp.net'

const issuanceResult = (t) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, new Uint8Array([1]))])])

test('fix1507: storing a token for an indexed peer moves it to the index tail', async () => {
	const entries = new Map()
	entries.set('tctoken:__index', JSON.stringify([ACTIVE, '628222@s.whatsapp.net', '628333@s.whatsapp.net']))
	const manager = new TcTokenManager({
		store: {
			get: async (key) => entries.get(key),
			set: async (key, value) => {
				entries.set(key, value)
			}
		},
		now: () => NOW_MS,
		query: async () => issuanceResult(NOW_S)
	})
	await manager.storeTcTokenFromResult(issuanceResult(NOW_S), ACTIVE)
	assert.deepEqual(
		JSON.parse(entries.get('tctoken:__index')),
		['628222@s.whatsapp.net', '628333@s.whatsapp.net', ACTIVE],
		'the active peer is the most recent index entry'
	)
})

test('fix1507: a refreshed peer survives eviction that drops colder entries', async () => {
	const entries = new Map()
	const seeded = [ACTIVE, ...Array.from({ length: MAX_TC_TOKEN_INDEX_ENTRIES - 1 }, (_, i) => `${2000000000 + i}@s.whatsapp.net`)]
	entries.set('tctoken:__index', JSON.stringify(seeded))
	const manager = new TcTokenManager({
		store: {
			get: async (key) => entries.get(key),
			set: async (key, value) => {
				entries.set(key, value)
			}
		},
		now: () => NOW_MS,
		query: async () => issuanceResult(NOW_S)
	})
	// Refresh the active peer, then store one new peer:
	// the eviction victim is the coldest entry, not the
	// refreshed one.
	await manager.storeTcTokenFromResult(issuanceResult(NOW_S), ACTIVE)
	await manager.storeTcTokenFromResult(issuanceResult(NOW_S), '628999@s.whatsapp.net')
	const index = JSON.parse(entries.get('tctoken:__index'))
	assert.equal(index.length, MAX_TC_TOKEN_INDEX_ENTRIES)
	assert.ok(index.includes(ACTIVE), 'the refreshed peer survives')
	assert.ok(!index.includes('2000000000@s.whatsapp.net'), 'the coldest entry is evicted')
	assert.equal(index[index.length - 1], '628999@s.whatsapp.net')
})
