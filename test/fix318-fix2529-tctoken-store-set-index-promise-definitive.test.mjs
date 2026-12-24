// fix2529 (HB-1015 addendum 159): a lawful ack inside an
// index store-set Promise carrying a definitive refusal
// field read as stored and indexed over an index write
// the store stated failed. The ack record was judged
// (fix1904, second site), the Promise carrying it was
// not; it now refuses send-failed. Fully offline.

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

const makeManager = (indexExtra) => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: (key, value) => {
			entries.set(key, value)
			return key === 'tctoken:__index' ? definitive(undefined, indexExtra) : Promise.resolve(undefined)
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result() })
	return { manager, entries }
}

test('fix2529 control: an index store-set Promise with empty error spellings stores and indexes', async () => {
	const { manager, entries } = makeManager({ error: 0, errors: [] })
	assert.equal(await manager.storeTcTokenFromResult(result(), PEER), true)
	assert.deepEqual(JSON.parse(entries.get('tctoken:__index')), [PEER])
})

test('fix2529: a definitive index store-set Promise refuses send-failed', async () => {
	for (const extra of [{ error: 'not written' }, { acknowledged: false }, { errors: ['not written'] }]) {
		const { manager } = makeManager(extra)
		await assert.rejects(manager.storeTcTokenFromResult(result(), PEER), (err) => err.code === 'service/send-failed', JSON.stringify(extra))
	}
})

test('fix2529 contrast: a definitive ack record refuses the same way', async () => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
			return key === 'tctoken:__index' ? { error: 'not written' } : undefined
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result() })
	await assert.rejects(manager.storeTcTokenFromResult(result(), PEER), (err) => err.code === 'service/send-failed')
})
