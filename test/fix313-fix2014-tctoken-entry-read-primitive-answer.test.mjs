// fix2014 (HB-1015 addendum 96): the tc-token write-path
// entry read judged only false/null, so any other
// non-string answer decoded as absent and an older token
// overwrote a newer stored one. Every non-string answer
// now refuses send-failed; only undefined is absent and a
// valid string still reads. Fully offline.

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
	test(`fix2014: an entry read answer of ${label} refuses and keeps the newer token`, async () => {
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
		assert.equal(JSON.parse(entries.get(`tctoken:${PEER}`)).timestamp, NOW_S - 100, 'the newer token still stands')
	})
}

test('fix2014 control: undefined stays absent and a valid string keeps the newer token', async () => {
	const { manager } = makeManager(undefined)
	assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
	assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 200, new Uint8Array([7])), PEER), false, 'the newer stored entry wins')
})
