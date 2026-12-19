// fix331-1549 — HB-1069 addendum 18: the tc-token index
// parse examined every stored entry with an includes()
// probe and a shift() per excess entry — quadratic work
// under the index lock, the cap applied only after the
// loop. The parse now walks from the tail with a
// bounded examined count and a Set dedupe.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager, MAX_TC_TOKEN_INDEX_ENTRIES } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000

const issuanceResult = () =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S) }, new Uint8Array([1]))])])

test('fix1549: a 12,000-entry index writes the capped tail, newest kept', async () => {
	const entries = new Map()
	const seeded = Array.from({ length: 12000 }, (_, i) => `${1000000000 + i}@s.whatsapp.net`)
	entries.set('tctoken:__index', JSON.stringify(seeded))
	const manager = new TcTokenManager({
		store: {
			get: async (key) => entries.get(key),
			set: async (key, value) => {
				entries.set(key, value)
			}
		},
		now: () => NOW_MS,
		query: async () => issuanceResult()
	})
	const started = Date.now()
	await manager.storeTcTokenFromResult(issuanceResult(), '628111@s.whatsapp.net')
	const elapsed = Date.now() - started
	// The pre-fix parse was quadratic (includes + shift
	// per entry): the same seed took tens of seconds.
	// The bounded tail walk answers in well under a
	// second; the threshold keeps a wide margin both
	// ways.
	assert.ok(elapsed < 5000, `the index update stays fast on a 12,000-entry index (took ${elapsed}ms)`)
	const written = JSON.parse(entries.get('tctoken:__index'))
	assert.equal(written.length, MAX_TC_TOKEN_INDEX_ENTRIES, 'the written index is capped')
	assert.ok(written.includes(`${1000000000 + 11999}@s.whatsapp.net`), 'the newest seeded entry survives')
	assert.equal(written[written.length - 1], '628111@s.whatsapp.net', 'the written peer is most recent')
	assert.ok(!written.includes('1000000000@s.whatsapp.net'), 'the oldest surplus is dropped')
})

test('fix1549: duplicate and non-canonical seeded entries dedupe to one canonical slot', async () => {
	const entries = new Map()
	entries.set(
		'tctoken:__index',
		JSON.stringify(['628222@s.whatsapp.net', '628222:5@s.whatsapp.net', '00628222@s.whatsapp.net', '628333@hosted', 'not-a-jid', 42])
	)
	const manager = new TcTokenManager({
		store: {
			get: async (key) => entries.get(key),
			set: async (key, value) => {
				entries.set(key, value)
			}
		},
		now: () => NOW_MS,
		query: async () => issuanceResult()
	})
	await manager.storeTcTokenFromResult(issuanceResult(), '628111@s.whatsapp.net')
	const written = JSON.parse(entries.get('tctoken:__index'))
	assert.deepEqual(written, ['628222@s.whatsapp.net', '628333@s.whatsapp.net', '628111@s.whatsapp.net'])
})
