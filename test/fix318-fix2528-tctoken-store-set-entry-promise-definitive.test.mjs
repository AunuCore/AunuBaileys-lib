// fix2528 (HB-1015 addendum 158): a lawful ack inside an
// entry store-set Promise carrying a definitive refusal
// field read as stored — entry and index both landed in
// the caller's verdict over a write the store stated
// failed. The ack record was judged (fix1904/fix2116),
// the Promise carrying it was not; it now refuses
// send-failed before the index write. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const result = () =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S - 100) }, new Uint8Array([1, 2, 3]))])])
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeManager = (entryExtra) => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: (key, value) => {
			entries.set(key, value)
			return key === 'tctoken:__index' ? Promise.resolve(undefined) : definitive(undefined, entryExtra)
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result() })
	return { manager, entries }
}

test('fix2528 control: an entry store-set Promise with empty error spellings stores entry and index', async () => {
	const { manager, entries } = makeManager({ error: 0, errors: [] })
	assert.equal(await manager.storeTcTokenFromResult(result(), PEER), true)
	assert.equal(entries.size, 2)
})

test('fix2528: a definitive entry store-set Promise refuses send-failed before the index', async () => {
	for (const extra of [{ error: 'not written' }, { acknowledged: false }, { errors: ['not written'] }]) {
		const { manager, entries } = makeManager(extra)
		await assert.rejects(manager.storeTcTokenFromResult(result(), PEER), (err) => err.code === 'service/send-failed', JSON.stringify(extra))
		assert.equal(entries.has('tctoken:__index'), false, 'the peer was not indexed behind the refusal')
	}
})

test('fix2528 contrast: a definitive ack record refuses the same way', async () => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
			return key === 'tctoken:__index' ? undefined : { error: 'not written' }
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result() })
	await assert.rejects(manager.storeTcTokenFromResult(result(), PEER), (err) => err.code === 'service/send-failed')
	assert.equal(entries.has('tctoken:__index'), false)
})
