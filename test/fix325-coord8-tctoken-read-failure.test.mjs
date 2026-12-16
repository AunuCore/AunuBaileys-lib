// fix325-coord8-tctoken-read-failure.test.mjs — batch
// 3.0.25 COORD8 item 343 (HB-1069 addendum 4): a
// TcTokenManager store read that failed was flattened
// into an absent entry on the write paths — one
// transient failure rewrote the index peer-only, let
// an older token overwrite a newer one, and erased a
// preserved senderTimestamp. A failed read is now a
// verdict that refuses the write; a corrupt stored
// value still reads as absent. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const peer = (n) => `62811${n}@s.whatsapp.net`

class FlakyStore {
	constructor() {
		this.entries = new Map()
		this.failures = []
	}

	failNextGet(key, times = 1) {
		this.failures.push({ key, times, skip: 0 })
	}

	failGetAfter(key, skip) {
		this.failures.push({ key, times: 1, skip })
	}

	async get(key) {
		const failure = this.failures.find((candidate) => candidate.key === key && candidate.times > 0)
		if (failure !== undefined) {
			if (failure.skip > 0) {
				failure.skip -= 1
			} else {
				failure.times -= 1
				throw new Error('store read failed')
			}
		}

		return this.entries.get(key)
	}

	async set(key, value) {
		this.entries.set(key, value)
	}
}

const issuanceResult = (t, bytes = new Uint8Array([1, 2, 3, 4])) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, bytes)])])

const makeManager = (store) =>
	new TcTokenManager({
		store,
		now: () => NOW_MS,
		query: async () => issuanceResult(NOW_S)
	})

const hasCode = (code) => (err) => err && err.code === code

test('item 343: a failed index read refuses the index write instead of orphaning peers', async () => {
	const store = new FlakyStore()
	const manager = makeManager(store)
	for (const n of [1, 2, 3]) {
		assert.equal(await manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100), peer(n)), true)
	}

	assert.equal(JSON.parse(store.entries.get('tctoken:__index')).length, 3)
	store.failNextGet('tctoken:__index')
	await assert.rejects(() => manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100), peer(4)), hasCode('service/send-failed'))
	assert.equal(JSON.parse(store.entries.get('tctoken:__index')).length, 3, 'the index kept every peer')

	// Control: the next store heals the index whole.
	assert.equal(await manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100), peer(4)), true)
	assert.equal(JSON.parse(store.entries.get('tctoken:__index')).length, 4)
})

test('item 343: a failed newer-wins re-read refuses the older token', async () => {
	const store = new FlakyStore()
	const manager = makeManager(store)
	assert.equal(await manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100, new Uint8Array([9])), peer(1)), true)
	store.failNextGet(`tctoken:${peer(1)}`)
	await assert.rejects(
		() => manager.storeTcTokenFromResult(issuanceResult(NOW_S - 200, new Uint8Array([7])), peer(1)),
		hasCode('service/send-failed')
	)
	const entry = await manager.readTcToken(peer(1))
	assert.equal(entry.timestamp, NOW_S - 100, 'the newer token still stands')
	assert.deepEqual([...entry.token], [9])
})

test('item 343: a failed expiry-clear re-read preserves the senderTimestamp', async () => {
	const store = new FlakyStore()
	const manager = makeManager(store)
	const expiredTs = NOW_S - 40 * 24 * 3600
	store.entries.set(
		`tctoken:${peer(1)}`,
		JSON.stringify({ token: Buffer.from([1, 2, 3]).toString('base64'), timestamp: expiredTs, senderTimestamp: NOW_S - 5000 })
	)
	// The first read finds the expired entry; the clear's
	// re-read inside the lock fails.
	store.failGetAfter(`tctoken:${peer(1)}`, 1)
	assert.equal(await manager.readTcToken(peer(1)), undefined, 'the read contract still answers undefined')
	const after = JSON.parse(store.entries.get(`tctoken:${peer(1)}`))
	assert.equal(after.senderTimestamp, NOW_S - 5000, 'the preserved senderTimestamp was not erased')
	assert.equal(after.timestamp, expiredTs, 'no destructive clear landed')
})

test('item 343 control: a corrupt stored entry still reads as absent and stores over', async () => {
	const store = new FlakyStore()
	const manager = makeManager(store)
	store.entries.set(`tctoken:${peer(1)}`, 'not-json{{{')
	assert.equal(await manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100), peer(1)), true)
	const entry = await manager.readTcToken(peer(1))
	assert.equal(entry.timestamp, NOW_S - 100)
})
