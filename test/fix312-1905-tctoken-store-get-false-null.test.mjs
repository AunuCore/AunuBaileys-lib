// fix1905 (HB-1015 addendum 68): the tc-token write-path reads
// decoded a false/null storeGet answer as absent, so an older
// token overwrote a newer stored one and the index rewrote
// peer-only. A false/null answer now refuses send-failed;
// undefined stays absent. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const result = (t, bytes) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, bytes)])])

const makeManager = (getOverride) => {
	const entries = new Map()
	const store = {
		get: async (key) => (getOverride ? getOverride(entries, key) : entries.get(key)),
		set: async (key, value) => {
			entries.set(key, value)
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result(NOW_S, new Uint8Array([1])) })
	return { manager, entries, store }
}

for (const answer of [false, null]) {
	test(`fix1905: an entry storeGet answer of ${String(answer)} refuses and keeps the newer token`, async () => {
		let poisoned = false
		const { manager, entries } = makeManager((map, key) => {
			if (poisoned && key === `tctoken:${PEER}`) return answer
			return map.get(key)
		})
		assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
		poisoned = true
		await assert.rejects(
			manager.storeTcTokenFromResult(result(NOW_S - 200, new Uint8Array([7])), PEER),
			(err) => err.code === 'service/send-failed'
		)
		poisoned = false
		const entry = JSON.parse(entries.get(`tctoken:${PEER}`))
		assert.equal(entry.timestamp, NOW_S - 100, 'the newer token still stands')
	})

	test(`fix1905: an index storeGet answer of ${String(answer)} refuses the index write`, async () => {
		let poisoned = false
		const { manager, entries } = makeManager((map, key) => {
			if (poisoned && key === 'tctoken:__index') return answer
			return map.get(key)
		})
		assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
		poisoned = true
		await assert.rejects(
			manager.storeTcTokenFromResult(result(NOW_S - 50, new Uint8Array([8])), '628222@s.whatsapp.net'),
			(err) => err.code === 'service/send-failed'
		)
		assert.equal(JSON.parse(entries.get('tctoken:__index')).length, 1, 'the index kept its peer')
	})
}

test('fix1905 control: an undefined storeGet answer stays absent and stores', async () => {
	const { manager } = makeManager(undefined)
	assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
})
