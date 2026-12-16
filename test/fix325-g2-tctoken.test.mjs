// fix325-g2-tctoken.test.mjs — batch 3.0.25 G2 item 90
// (HB-1069): the trusted-contact token lifecycle — privacy
// issuance, 'tctoken' namespace storage with the '__index'
// sentinel, the four-bucket rolling window, the regular-user
// gate, and the <tctoken> attach node. Reads never throw.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager, isTcTokenRegularUser } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const PEER = '628111@s.whatsapp.net'
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000

class FakeStore {
	constructor() {
		this.entries = new Map()
	}

	async get(key) {
		return this.entries.get(key)
	}

	async set(key, value) {
		this.entries.set(key, value)
	}
}

const issuanceResult = (t, bytes = new Uint8Array([1, 2, 3, 4])) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t), jid: '628999@s.whatsapp.net' }, bytes)])])

test('item 90: issuance sends the recorded privacy iq and stores under the fallback JID', async () => {
	const store = new FakeStore()
	const queries = []
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		query: async (stanza) => {
			queries.push(stanza)
			return issuanceResult(NOW_S)
		}
	})
	const issued = await manager.issueTcTokenIfNeeded(PEER)
	assert.equal(issued, true)
	assert.equal(queries.length, 1)
	assert.equal(queries[0].attrs.xmlns, 'privacy')
	assert.equal(queries[0].attrs.type, 'set')
	assert.equal(queries[0].content[0].tag, 'tokens')
	assert.equal(queries[0].content[0].content[0].attrs.type, 'trusted_contact')
	assert.equal(queries[0].content[0].content[0].attrs.jid, PEER)
	const entry = await manager.readTcToken(PEER)
	assert.deepEqual([...entry.token], [1, 2, 3, 4])
	assert.equal(entry.timestamp, NOW_S)
	assert.equal(entry.senderTimestamp, NOW_S)
	assert.deepEqual(JSON.parse(store.entries.get('tctoken:__index')), [PEER], 'the index sentinel lists the storage JID')
	const attach = await manager.buildTcTokenNode(PEER)
	assert.equal(attach.tag, 'tctoken')
	assert.equal(attach.attrs.t, String(NOW_S))
	assert.deepEqual([...attach.content], [1, 2, 3, 4])
})

test('item 90: a current-bucket sender timestamp is not due; concurrent issuance dedupes', async () => {
	const store = new FakeStore()
	let queryCount = 0
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		query: async () => {
			queryCount += 1
			await new Promise((resolve) => setImmediate(resolve))
			return issuanceResult(NOW_S)
		}
	})
	const [first, second] = await Promise.all([manager.issueTcTokenIfNeeded(PEER), manager.issueTcTokenIfNeeded(PEER)])
	assert.equal(first, true)
	assert.equal(second, true)
	assert.equal(queryCount, 1, 'one in-flight issuance per peer')
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), false, 'the same bucket is not due again')
	assert.equal(queryCount, 1)
})

test('item 90: an expired token reads undefined and clears while preserving senderTimestamp', async () => {
	const store = new FakeStore()
	const old = NOW_S - 4 * 604_800
	store.entries.set(`tctoken:${PEER}`, JSON.stringify({ token: btoa('old-token'), timestamp: old, senderTimestamp: NOW_S }))
	const manager = new TcTokenManager({ store, now: () => NOW_MS })
	assert.equal(await manager.readTcToken(PEER), undefined)
	const cleared = JSON.parse(store.entries.get(`tctoken:${PEER}`))
	assert.equal(cleared.token, undefined)
	assert.equal(cleared.senderTimestamp, NOW_S)
})

test('item 90: the regular-user gate excludes PSA, bot ranges and non-users; reads never throw', async () => {
	assert.equal(isTcTokenRegularUser(PEER), true)
	assert.equal(isTcTokenRegularUser('0@s.whatsapp.net'), false)
	assert.equal(isTcTokenRegularUser('13135550123@s.whatsapp.net'), false)
	assert.equal(isTcTokenRegularUser('120363111@g.us'), false)
	const store = {
		async get() {
			throw new Error('store boom')
		},
		async set() {
			throw new Error('store boom')
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS })
	assert.equal(await manager.readTcToken(PEER), undefined)
	assert.equal(await manager.buildTcTokenNode(PEER), undefined)
	assert.equal(await manager.issueTcTokenIfNeeded('120363111@g.us'), false)
})

test('item 90: an older issuance timestamp never overwrites a newer stored token', async () => {
	const store = new FakeStore()
	const manager = new TcTokenManager({ store, now: () => NOW_MS })
	assert.equal(await manager.storeTcTokenFromResult(issuanceResult(NOW_S, new Uint8Array([9])), PEER), true)
	assert.equal(await manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100, new Uint8Array([7])), PEER), false)
	const entry = await manager.readTcToken(PEER)
	assert.deepEqual([...entry.token], [9])
})
