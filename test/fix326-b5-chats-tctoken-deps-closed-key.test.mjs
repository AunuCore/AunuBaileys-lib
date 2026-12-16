// fix326-b5-chats-tctoken-deps-closed-key.test.mjs — batch 3.0.26 B5
// item 82 (HB-729 addendum 36): TcTokenManagerDeps accepted
// typo'd keys silently — 'issueToLID' never activated the
// issue-to-LID behaviour and nothing said so. Trials fail
// without the fix; controls pin the recorded keys.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const hasCode = (code) => (err) => err && err.code === code

const makeStore = () => {
	const entries = new Map()
	return {
		get: async (key) => entries.get(key),
		set: async (key, value) => entries.set(key, value)
	}
}

test('item 82: a typo deps key refuses at construction', () => {
	assert.throws(
		() => new TcTokenManager({ store: makeStore(), issueToLID: true }),
		hasCode('service/invalid-request'),
		'the typo key is named instead of vanishing'
	)
})

test('item 82 control: the recorded deps keys construct cleanly', () => {
	const manager = new TcTokenManager({
		store: makeStore(),
		now: () => 1_700_000_000_000,
		issueToLid: true,
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	})
	assert.ok(manager)
})
