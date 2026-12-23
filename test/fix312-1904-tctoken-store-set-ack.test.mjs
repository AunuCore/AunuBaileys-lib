// fix1904 (HB-1015 addendum 67): the tc-token entry and index
// writes discarded the storeSet ack, so a store answering
// false/null reported the token stored while nothing persisted.
// A false/null ack at either site now refuses send-failed; a
// void ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const result = () =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S - 100) }, new Uint8Array([1, 2, 3]))])])

const makeManager = (setImpl) => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => setImpl(entries, key, value)
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result() })
	return { manager, entries }
}

for (const ack of [false, null]) {
	test(`fix1904: an entry storeSet ack of ${String(ack)} refuses send-failed`, async () => {
		const { manager, entries } = makeManager(async () => ack)
		await assert.rejects(manager.storeTcTokenFromResult(result(), PEER), (err) => err.code === 'service/send-failed')
		assert.equal(entries.size, 0, 'nothing persisted behind the refusal')
	})

	test(`fix1904: an index storeSet ack of ${String(ack)} refuses send-failed`, async () => {
		const { manager, entries } = makeManager(async (map, key, value) => {
			if (key === 'tctoken:__index') return ack
			map.set(key, value)
			return undefined
		})
		await assert.rejects(manager.storeTcTokenFromResult(result(), PEER), (err) => err.code === 'service/send-failed')
		assert.equal(entries.has('tctoken:__index'), false, 'the peer was not indexed')
	})
}

test('fix1904 control: void storeSet acks store entry and index', async () => {
	const { manager, entries } = makeManager(async (map, key, value) => {
		map.set(key, value)
		return undefined
	})
	assert.equal(await manager.storeTcTokenFromResult(result(), PEER), true)
	assert.equal(entries.size, 2)
})
