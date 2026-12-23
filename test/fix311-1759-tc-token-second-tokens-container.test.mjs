// fix311-1759 — HB-609 addendum 152: only the first <tokens>
// container was scanned, so an empty/junk first container
// shadowed the live token in the second. Every container is
// scanned under one shared examined budget. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_S = 1_800_000_000
const PEER = '628111@s.whatsapp.net'

const makeManager = () => {
	const map = new Map()
	const store = {
		async get(key) {
			return map.get(key)
		},
		async set(key, value) {
			map.set(key, value)
		}
	}
	return new TcTokenManager({ store, now: () => NOW_S * 1000 })
}

const tokenNode = () => ({
	tag: 'token',
	attrs: { jid: PEER, type: 'trusted_contact', t: String(NOW_S) },
	content: new Uint8Array([7, 7, 7])
})
const container = (children) => ({ tag: 'tokens', attrs: {}, content: children })
const resultOf = (containers) => ({ tag: 'iq', attrs: { type: 'result' }, content: containers })

test('fix1759: a live token in the second container stores past an empty first', async () => {
	const manager = makeManager()
	const stored = await manager.storeTcTokenFromResult(resultOf([container([]), container([tokenNode()])]), PEER)
	assert.equal(stored, true)
	const read = await manager.readTcToken(PEER)
	assert.equal(read?.token[0], 7)
})

test('fix1759: a live token in the second container stores past a junk first', async () => {
	const manager = makeManager()
	const junk = { tag: 'token', attrs: { jid: PEER, type: 'other', t: String(NOW_S) }, content: new Uint8Array([1]) }
	const stored = await manager.storeTcTokenFromResult(resultOf([container([junk]), container([tokenNode()])]), PEER)
	assert.equal(stored, true)
	const read = await manager.readTcToken(PEER)
	assert.equal(read?.token[0], 7)
})

test('fix1759 control: a single container still stores', async () => {
	const manager = makeManager()
	assert.equal(await manager.storeTcTokenFromResult(resultOf([container([tokenNode()])]), PEER), true)
})
