// fix2527 (HB-1015 addendum 157): a lawful stored token
// string inside a store-get Promise carrying a definitive
// refusal field read as present — the store stated the
// read failed beside the value it handed back. A
// non-string answer was judged (fix1905), the Promise
// carrying a string was not; the read now answers absent,
// and a write-path read refuses send-failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const result = () =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S - 100) }, new Uint8Array([1, 2, 3, 4]))])])
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeManager = () => {
	const entries = new Map()
	const state = { poison: undefined }
	const store = {
		get: (key) => {
			if (state.poison !== undefined && key === `tctoken:${PEER}`) {
				return definitive(entries.get(key), state.poison)
			}

			return Promise.resolve(entries.get(key))
		},
		set: async (key, value) => {
			entries.set(key, value)
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result() })
	return { manager, entries, state }
}

test('fix2527 control: a store-get Promise with empty error spellings reads the token', async () => {
	const { manager, state } = makeManager()
	assert.equal(await manager.storeTcTokenFromResult(result(), PEER), true)
	state.poison = { error: 0, errors: [] }
	assert.equal((await manager.readTcToken(PEER)).token.length, 4)
})

test('fix2527: a definitive store-get Promise reads absent and refuses a write-path read', async () => {
	for (const extra of [{ error: 'read failed' }, { acknowledged: false }, { errors: ['read failed'] }]) {
		const { manager, state } = makeManager()
		assert.equal(await manager.storeTcTokenFromResult(result(), PEER), true)
		state.poison = extra
		assert.equal(await manager.readTcToken(PEER), undefined, JSON.stringify(extra))
		await assert.rejects(manager.storeTcTokenFromResult(result(), PEER), (err) => err.code === 'service/send-failed', JSON.stringify(extra))
	}
})

test('fix2527 contrast: an error-only store-get answer reads absent', async () => {
	const { manager, entries } = makeManager()
	assert.equal(await manager.storeTcTokenFromResult(result(), PEER), true)
	entries.set(`tctoken:${PEER}`, JSON.stringify({ error: 'read failed' }))
	assert.equal(await manager.readTcToken(PEER), undefined)
})
