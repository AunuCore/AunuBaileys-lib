// fix329-fix1309 — batch 3.0.29 item 42 (HB-1069 addendum 8):
// one tc-token store write that never settled held the single
// index chain (and its peer lock) forever — every other peer
// storing a token wedged behind it with no verdict. Store
// calls now race a bound (storeTimeoutMs): the timeout
// refuses structured and frees both chains.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const PEER_A = '628111@s.whatsapp.net'
const PEER_B = '628222@s.whatsapp.net'
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000

const issuanceResult = (jid) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S), jid }, new Uint8Array([1, 2, 3]))])])

test('fix1309: a hung index write refuses structured and frees the chains for other peers', async () => {
	const entries = new Map()
	let hangIndex = true
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			if (hangIndex && key === 'tctoken:__index') {
				hangIndex = false
				await new Promise(() => {})
			}

			entries.set(key, value)
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, storeTimeoutMs: 60 })
	const keepalive = setInterval(() => {}, 1000)
	try {
		const started = performance.now()
		const [a, b] = await Promise.allSettled([
			manager.storeTcTokenFromResult(issuanceResult(PEER_A), PEER_A),
			manager.storeTcTokenFromResult(issuanceResult(PEER_B), PEER_B)
		])
		const elapsed = performance.now() - started
		// Peer A's index write hung: its store refuses
		// structured within the bound, and peer B — queued
		// behind the same index chain — settles instead of
		// wedging forever.
		assert.equal(a.status, 'rejected')
		assert.equal(a.reason?.code, 'service/send-failed')
		assert.deepEqual(b, { status: 'fulfilled', value: true })
		assert.ok(elapsed < 5000, `both settled promptly (${elapsed} ms)`)
		assert.ok(entries.has(`tctoken:${PEER_B}`), 'peer B entry landed')
	} finally {
		clearInterval(keepalive)
	}
})

test('fix1309 control: a settling store stores both peers and the index', async () => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, storeTimeoutMs: 60 })
	assert.equal(await manager.storeTcTokenFromResult(issuanceResult(PEER_A), PEER_A), true)
	assert.equal(await manager.storeTcTokenFromResult(issuanceResult(PEER_B), PEER_B), true)
	assert.deepEqual(JSON.parse(entries.get('tctoken:__index')).sort(), [PEER_A, PEER_B].sort())
})

test('fix1309: a malformed storeTimeoutMs refuses at construction', () => {
	const store = { get: async () => undefined, set: async () => {} }
	for (const bad of [0, -1, Number.NaN, '60']) {
		assert.throws(() => new TcTokenManager({ store, storeTimeoutMs: bad }), (err) => err?.code === 'service/invalid-request')
	}
})
