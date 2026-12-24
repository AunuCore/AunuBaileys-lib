// fix2530 (HB-1069 addendum 32): a lawful issuance node
// inside a query Promise carrying a definitive refusal
// field was accepted — the token stored and the attempt
// marker recorded over an answer stated failed. The
// result node was judged (fix2398), the Promise carrying
// it was not; it now takes the invalid-response verdict
// and records no marker, so a lawful retry still issues.
// Fully offline.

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

const makeManager = (query) => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query })
	return { manager, entries }
}

test('fix2530 control: a query Promise with empty error spellings issues and stores', async () => {
	const { manager } = makeManager(() => definitive(result(), { error: 0, errors: [] }))
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), true)
	assert.equal((await manager.readTcToken(PEER)).token.length, 4)
})

test('fix2530: a definitive query Promise refuses invalid-response, stores nothing, records no marker', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }, { errors: ['not issued'] }]) {
		let queries = 0
		const { manager, entries } = makeManager(() => {
			queries += 1
			return queries === 1 ? definitive(result(), extra) : Promise.resolve(result())
		})
		await assert.rejects(manager.issueTcTokenIfNeeded(PEER), (err) => err.code === 'service/invalid-response', JSON.stringify(extra))
		assert.equal(entries.size, 0, 'nothing stored or memoised behind the refusal')
		assert.equal(await manager.issueTcTokenIfNeeded(PEER), true, 'the lawful retry still issues in the same bucket')
		assert.equal((await manager.readTcToken(PEER)).token.length, 4)
	}
})

test('fix2530 contrast: an error-only query answer refuses invalid-response', async () => {
	const { manager, entries } = makeManager(async () => ({ error: 'not issued' }))
	await assert.rejects(manager.issueTcTokenIfNeeded(PEER), (err) => err.code === 'service/invalid-response')
	assert.equal(entries.size, 0)
})
