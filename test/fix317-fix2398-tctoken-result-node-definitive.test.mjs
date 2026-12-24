// fix2398 (HB-1069 addendum 31): a tc-token from an
// issuance result whose top node, or the content array it
// carries, bore a definitive refusal field was stored and
// read back. Nothing now stores from such a carrier, like
// an unreadable result. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'

const makeManager = () => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
			return undefined
		}
	}
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	})
	return { manager, entries }
}

const tokenNode = () => ({
	tag: 'token',
	attrs: { type: 'trusted_contact', t: String(NOW_S - 100) },
	content: new Uint8Array(16).fill(3)
})
const container = () => ({ tag: 'tokens', attrs: {}, content: [tokenNode()] })
const resultOf = (extra = {}) => ({ tag: 'iq', attrs: { type: 'result' }, content: [container()], ...extra })

test('fix2398 control: a lawful issuance result stores and reads back', async () => {
	const { manager } = makeManager()
	assert.equal(await manager.storeTcTokenFromResult(resultOf({ error: '' }), PEER), true)
	assert.equal((await manager.readTcToken(PEER)).token.length, 16)
})

test('fix2398: a definitive result node stores nothing', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }, { errors: ['not issued'] }]) {
		const { manager, entries } = makeManager()
		assert.equal(await manager.storeTcTokenFromResult(resultOf(extra), PEER), false, JSON.stringify(extra))
		assert.equal(entries.size, 0, JSON.stringify(extra))
		assert.equal(await manager.readTcToken(PEER), undefined, JSON.stringify(extra))
	}
})

test('fix2398: a definitive content array stores nothing', async () => {
	for (const extra of [{ error: 'not issued' }, { acknowledged: false }, { errors: ['not issued'] }]) {
		const { manager, entries } = makeManager()
		const content = [container()]
		Object.assign(content, extra)
		const result = { tag: 'iq', attrs: { type: 'result' }, content }
		assert.equal(await manager.storeTcTokenFromResult(result, PEER), false, JSON.stringify(extra))
		assert.equal(entries.size, 0, JSON.stringify(extra))
		assert.equal(await manager.readTcToken(PEER), undefined, JSON.stringify(extra))
	}
})

test('fix2398 contrast: an error-only result stores nothing', async () => {
	const { manager, entries } = makeManager()
	assert.equal(await manager.storeTcTokenFromResult({ tag: 'iq', attrs: {}, error: 'not issued' }, PEER), false)
	assert.equal(entries.size, 0)
})
