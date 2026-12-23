// fix310-1686-tctoken-late-store-write.test.mjs — HB-1069
// addendum 19 (batch 3.1.0 G3 item 18): a tc-token store
// write the bound abandoned landed after a newer write
// and overwrote it — the late write carries a
// read-modify-write snapshot, not an idempotent value.
// Writes now land in per-key enqueue order and a
// write-path read waits (bounded) for pending writes.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const NOW_S = 1_800_000_000
const PEER_A = '628111@s.whatsapp.net'
const PEER_B = '628222@s.whatsapp.net'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const tokenResult = (t, byte) =>
	node('iq', { type: 'result' }, [
		node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, new Uint8Array([byte, byte, byte]))])
	])

class SlowStore {
	constructor() {
		this.map = new Map()
		this.delayEntrySetMs = 0
		this.delayIndexSetMs = 0
	}
	async get(key) {
		return this.map.get(key)
	}
	async set(key, value) {
		if (key === 'tctoken:__index' && this.delayIndexSetMs > 0) {
			const delay = this.delayIndexSetMs
			this.delayIndexSetMs = 0
			await sleep(delay)
		} else if (key !== 'tctoken:__index' && this.delayEntrySetMs > 0) {
			const delay = this.delayEntrySetMs
			this.delayEntrySetMs = 0
			await sleep(delay)
		}
		this.map.set(key, value)
	}
}

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

test('fix1686: a late entry write cannot regress the newer token', async () => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		const store = new SlowStore()
		const manager = new TcTokenManager({ store, now: () => NOW_S * 1000, storeTimeoutMs: 100 })
		store.delayEntrySetMs = 180
		const first = await settle(manager.storeTcTokenFromResult(tokenResult(NOW_S, 1), PEER_A))
		assert.equal(first.ok, false, 'the slow first store takes the bound verdict')
		assert.equal(first.code, 'service/send-failed')
		const second = await settle(manager.storeTcTokenFromResult(tokenResult(NOW_S + 1000, 2), PEER_A))
		assert.equal(second.ok, true, 'the newer store lands after the pending write settles')
		await sleep(250)
		const read = await manager.readTcToken(PEER_A)
		assert.equal(read?.timestamp, NOW_S + 1000, 'the newer token stands after the late write lands')
		assert.equal(read?.senderTimestamp, NOW_S + 1000)
		assert.equal(read?.token[0], 2)
	} finally {
		clearInterval(keepalive)
	}
})

test('fix1686: a late index write cannot orphan the peer a later update added', async () => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		const store = new SlowStore()
		const manager = new TcTokenManager({ store, now: () => NOW_S * 1000, storeTimeoutMs: 100 })
		store.delayIndexSetMs = 180
		const first = await settle(manager.storeTcTokenFromResult(tokenResult(NOW_S, 1), PEER_A))
		assert.equal(first.ok, false, 'the slow first index write takes the bound verdict')
		const second = await settle(manager.storeTcTokenFromResult(tokenResult(NOW_S, 2), PEER_B))
		assert.equal(second.ok, true)
		await sleep(250)
		const index = JSON.parse(store.map.get('tctoken:__index'))
		assert.ok(index.includes(PEER_A), 'the first peer stays indexed')
		assert.ok(index.includes(PEER_B), 'the second peer is not orphaned by the late index write')
		const readB = await manager.readTcToken(PEER_B)
		assert.equal(readB?.token[0], 2)
	} finally {
		clearInterval(keepalive)
	}
})
