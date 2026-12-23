// fix2013 (HB-1015 addendum 95): the tc-token entry and
// index writes judged the store ack only for false/null,
// so any other primitive/array ack reported the token
// stored while nothing persisted. Every primitive/array
// ack at either site now refuses send-failed; void and
// object acks stay lawful. Fully offline.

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

for (const [label, ack] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', NaN], ['array', []], ['false', false], ['null', null]]) {
	test(`fix2013: an entry store ack of ${label} refuses send-failed`, async () => {
		const { manager, entries } = makeManager(undefined, async () => ack)
		await assert.rejects(manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), (err) => err.code === 'service/send-failed')
		assert.equal(entries.size, 0, 'nothing persisted behind the refusal')
	})

	test(`fix2013: an index store ack of ${label} refuses send-failed`, async () => {
		const { manager, entries } = makeManager(undefined, async (map, key, value) => {
			if (key === 'tctoken:__index') return ack
			map.set(key, value)
			return undefined
		})
		await assert.rejects(manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), (err) => err.code === 'service/send-failed')
		assert.equal(entries.has('tctoken:__index'), false, 'the peer was not indexed')
	})
}

for (const [label, ack] of [['void', undefined], ['object', {}]]) {
	test(`fix2013 control: ${label} store acks store entry and index`, async () => {
		const { manager, entries } = makeManager(undefined, async (map, key, value) => {
			map.set(key, value)
			return ack
		})
		assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
		assert.equal(entries.size, 2)
	})
}
