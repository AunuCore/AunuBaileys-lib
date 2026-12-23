// fix311-1747 — HB-1069 addendum 23: identical token nodes
// in one result each paid full form resolution and a full
// entry+index write cycle. Resolution is memoised per node
// jid within the call and identical tokens store once.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_S = 1_800_000_000
const PEER = '628111@s.whatsapp.net'

test('fix1747: eight identical token nodes resolve and write once', async () => {
	const map = new Map()
	let entryWrites = 0
	let resolverCalls = 0
	const store = {
		async get(key) {
			return map.get(key)
		},
		async set(key, value) {
			if (key !== 'tctoken:__index') entryWrites += 1
			map.set(key, value)
		}
	}
	const manager = new TcTokenManager({
		store,
		now: () => NOW_S * 1000,
		resolveStorageJid: (jid) => {
			resolverCalls += 1
			return jid
		},
		resolveIssuanceJid: () => {
			resolverCalls += 1
			return undefined
		}
	})
	const tokenNode = () => ({
		tag: 'token',
		attrs: { jid: PEER, type: 'trusted_contact', t: String(NOW_S) },
		content: new Uint8Array([7, 7, 7])
	})
	const result = {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'tokens', attrs: {}, content: Array.from({ length: 8 }, tokenNode) }]
	}
	const stored = await manager.storeTcTokenFromResult(result, PEER)
	assert.equal(stored, true)
	assert.equal(entryWrites, 1, 'the identical token is written once, not per node')
	assert.ok(resolverCalls <= 12, `form resolution is memoised per node jid (saw ${resolverCalls})`)
	const read = await manager.readTcToken(PEER)
	assert.equal(read?.token[0], 7)
})
