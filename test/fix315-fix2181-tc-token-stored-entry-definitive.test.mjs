// fix2181 (HB-1069 addendum 27): a stored tc-token entry
// carrying a definitive refusal field (error /
// acknowledged:false) beside its token read as a live token
// and built an attach node. The entry now reads as
// unreadable, like every other malformed entry. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const result = (bytes) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S - 100) }, bytes)])])

const makeManager = () => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
			return undefined
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result(new Uint8Array([1])) })
	return { manager, entries }
}

const seedThenMutate = async (mutate) => {
	const { manager, entries } = makeManager()
	assert.equal(await manager.storeTcTokenFromResult(result(new Uint8Array(16).fill(3)), PEER), true)
	const entryKey = [...entries.keys()].find((key) => !key.endsWith('__index'))
	const stored = JSON.parse(entries.get(entryKey))
	entries.set(entryKey, JSON.stringify(mutate(stored)))
	return manager
}

test('fix2181 control: a lawful stored entry reads and attaches', async () => {
	const manager = await seedThenMutate((stored) => stored)
	const read = await manager.readTcToken(PEER)
	assert.equal(read.token.length, 16)
	const attach = await manager.buildTcTokenNode(PEER)
	assert.equal(attach.tag, 'tctoken')
	assert.equal(attach.content.length, 16)
})

test('fix2181: a stored entry with an error field reads as absent', async () => {
	const manager = await seedThenMutate((stored) => ({ ...stored, error: 'not issued' }))
	assert.equal(await manager.readTcToken(PEER), undefined)
	assert.equal(await manager.buildTcTokenNode(PEER), undefined)
})

test('fix2181: a stored entry with acknowledged:false reads as absent', async () => {
	const manager = await seedThenMutate((stored) => ({ ...stored, acknowledged: false }))
	assert.equal(await manager.readTcToken(PEER), undefined)
	assert.equal(await manager.buildTcTokenNode(PEER), undefined)
})

test('fix2181 contrast: an error-only stored entry reads as absent', async () => {
	const manager = await seedThenMutate(() => ({ error: 'not issued' }))
	assert.equal(await manager.readTcToken(PEER), undefined)
	assert.equal(await manager.buildTcTokenNode(PEER), undefined)
})
