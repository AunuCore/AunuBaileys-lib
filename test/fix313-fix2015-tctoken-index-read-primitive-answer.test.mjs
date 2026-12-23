// fix2015 (HB-1015 addendum 97): the tc-token index reads
// (the index write and the identical-token heal) judged
// only false/null, so any other non-string answer decoded
// as an empty index and rewrote it peer-only. Every
// non-string answer at either site now refuses send-failed;
// a valid string index still reads. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const result = (t, bytes) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, bytes)])])

const makeManager = (getOverride, setOverride) => {
	const entries = new Map()
	const store = {
		get: async (key) => (getOverride ? getOverride(entries, key) : entries.get(key)),
		set: async (key, value) => {
			if (setOverride) return setOverride(entries, key, value)
			entries.set(key, value)
			return undefined
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result(NOW_S, new Uint8Array([1])) })
	return { manager, entries }
}

for (const [label, answer] of [['zero', 0], ['true', true], ['nan', NaN], ['array', []], ['object', {}], ['false', false], ['null', null]]) {
	test(`fix2015: an index read answer of ${label} refuses the index write`, async () => {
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
		assert.deepEqual(JSON.parse(entries.get('tctoken:__index')), [PEER], 'the index kept its peer')
	})

	test(`fix2015: a heal index read answer of ${label} refuses`, async () => {
		let poisoned = false
		const { manager, entries } = makeManager((map, key) => {
			if (poisoned && key === 'tctoken:__index') return answer
			return map.get(key)
		})
		assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
		poisoned = true
		await assert.rejects(
			manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER),
			(err) => err.code === 'service/send-failed'
		)
		assert.deepEqual(JSON.parse(entries.get('tctoken:__index')), [PEER], 'the index stands')
	})
}

test('fix2015 control: a valid string index retains the other peer', async () => {
	const { manager, entries } = makeManager(undefined)
	assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
	assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 50, new Uint8Array([8])), '628222@s.whatsapp.net'), true)
	assert.deepEqual(JSON.parse(entries.get('tctoken:__index')), [PEER, '628222@s.whatsapp.net'])
})
