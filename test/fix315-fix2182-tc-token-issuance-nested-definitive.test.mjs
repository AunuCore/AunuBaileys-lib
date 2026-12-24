// fix2182 (HB-1069 addendum 28): an issuance result whose
// tokens container, token node, or token bytes carried a
// definitive refusal field still stored the token beside
// the refusal. Each level now skips like an unreadable
// entry, and a later lawful container/token may still
// store. Fully offline.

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

const tokenNode = (extra = {}, bytes = new Uint8Array(16).fill(3)) => ({
	tag: 'token',
	attrs: { type: 'trusted_contact', t: String(NOW_S - 100) },
	content: bytes,
	...extra
})
const container = (children, extra = {}) => ({ tag: 'tokens', attrs: {}, content: children, ...extra })
const resultOf = (containers) => ({ tag: 'iq', attrs: { type: 'result' }, content: containers })

test('fix2182 control: a lawful issuance result stores and reads back', async () => {
	const { manager } = makeManager()
	assert.equal(await manager.storeTcTokenFromResult(resultOf([container([tokenNode()])]), PEER), true)
	assert.equal((await manager.readTcToken(PEER)).token.length, 16)
})

test('fix2182: a definitive container, token node, or bytes stores nothing', async () => {
	const definitiveBytes = new Uint8Array(16).fill(3)
	definitiveBytes.error = 'not issued'
	const unacknowledgedBytes = new Uint8Array(16).fill(3)
	unacknowledgedBytes.acknowledged = false
	const cases = [
		['container error', container([tokenNode()], { error: 'not issued' })],
		['container acknowledged:false', container([tokenNode()], { acknowledged: false })],
		['token node error', container([tokenNode({ error: 'not issued' })])],
		['token node acknowledged:false', container([tokenNode({ acknowledged: false })])],
		['bytes error', container([tokenNode({}, definitiveBytes)])],
		['bytes acknowledged:false', container([tokenNode({}, unacknowledgedBytes)])]
	]
	for (const [label, tokens] of cases) {
		const { manager, entries } = makeManager()
		assert.equal(await manager.storeTcTokenFromResult(resultOf([tokens]), PEER), false, label)
		assert.equal(entries.size, 0, label)
		assert.equal(await manager.readTcToken(PEER), undefined, label)
	}
})

test('fix2182 contrast: an error-only token node stores nothing', async () => {
	const { manager, entries } = makeManager()
	const errorOnly = { tag: 'token', attrs: {}, error: 'not issued' }
	assert.equal(await manager.storeTcTokenFromResult(resultOf([container([errorOnly])]), PEER), false)
	assert.equal(entries.size, 0)
})

test('fix2182: a lawful token behind a definitive one still stores', async () => {
	const { manager } = makeManager()
	const result = resultOf([
		container([tokenNode()], { error: 'not issued' }),
		container([tokenNode({ acknowledged: false }), tokenNode()])
	])
	assert.equal(await manager.storeTcTokenFromResult(result, PEER), true)
	assert.equal((await manager.readTcToken(PEER)).token.length, 16)
})
