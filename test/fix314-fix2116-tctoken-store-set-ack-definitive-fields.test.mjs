// fix2116 (HB-1015 addendum 110): a tc-token store answering a
// definitive record ({acknowledged:false} / non-empty error)
// read as written at both the entry and index writes, so
// stored=true stood over an empty store. Both sites now
// refuse service/send-failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const result = (t, bytes) => node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, bytes)])])

const makeManager = (setOverride) => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			if (setOverride) return setOverride(entries, key, value)
			entries.set(key, value)
			return undefined
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result(NOW_S, new Uint8Array([1])) })
	return { manager, entries }
}

for (const [label, ack] of [['acknowledged-false', { acknowledged: false }], ['error', { error: 'not written' }]]) {
	test(`fix2116: an entry store ${label} record refuses send-failed`, async () => {
		const { manager, entries } = makeManager(async () => ack)
		await assert.rejects(manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), (err) => err.code === 'service/send-failed')
		assert.equal(entries.size, 0, 'nothing persisted behind the refusal')
	})

	test(`fix2116: an index store ${label} record refuses send-failed`, async () => {
		const { manager, entries } = makeManager(async (map, key, value) => {
			if (key === 'tctoken:__index') return ack
			map.set(key, value)
			return undefined
		})
		await assert.rejects(manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), (err) => err.code === 'service/send-failed')
		assert.equal(entries.has('tctoken:__index'), false, 'the peer was not indexed')
	})
}

for (const [label, ack] of [['void', undefined], ['plain object', {}], ['acknowledged-true', { acknowledged: true }]]) {
	test(`fix2116 control: ${label} store acks store entry and index`, async () => {
		const { manager, entries } = makeManager(async (map, key, value) => {
			map.set(key, value)
			return ack
		})
		assert.equal(await manager.storeTcTokenFromResult(result(NOW_S - 100, new Uint8Array([9])), PEER), true)
		assert.equal(entries.size, 2)
	})
}
