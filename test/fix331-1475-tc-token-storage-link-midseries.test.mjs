// fix331-1475 — HB-1069 addendum 13: a token stored under
// the pre-link PN form was unreadable after the resolver
// flipped to the LID form — the send-path attach missed
// the live token and issuance re-queried inside the same
// bucket (the attempt marker sat in the unread entry).
// Reads merge every storage form; writes migrate to the
// primary form and blank the old one.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const PEER = '628111@s.whatsapp.net'
const PEER_LID = '999@lid'
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000

const makeStore = () => {
	const entries = new Map()
	return {
		entries,
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
		}
	}
}

const issuanceResult = (t) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, new Uint8Array([7, 8, 9]))])])

test('fix1475: a pre-link token stays readable after the link is learned, and issuance does not re-query', async () => {
	const store = makeStore()
	let linked = false
	let queries = 0
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		resolveStorageJid: (jid) => (linked ? PEER_LID : jid),
		query: async () => {
			queries += 1
			return issuanceResult(NOW_S)
		}
	})
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), true)
	assert.equal(queries, 1)
	assert.ok(await manager.readTcToken(PEER), 'the token reads before the link')

	linked = true
	const after = await manager.readTcToken(PEER)
	assert.ok(after, 'the pre-link token is still readable after the flip')
	assert.deepEqual([...after.token], [7, 8, 9])
	assert.ok(await manager.buildTcTokenNode(PEER), 'the attach node builds after the flip')
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), false, 'the same bucket is not due again after the flip')
	assert.equal(queries, 1, 'no second issuance query inside the bucket')
})

test('fix1475: a tokenless attempt marker recorded pre-link suppresses re-issuance post-link', async () => {
	const store = makeStore()
	let linked = false
	let queries = 0
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		resolveStorageJid: (jid) => (linked ? PEER_LID : jid),
		query: async () => {
			queries += 1
			return node('iq', { type: 'result' }, [])
		}
	})
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1)
	linked = true
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), false)
	assert.equal(queries, 1, 'the pre-link attempt marker is read after the flip')
})

test('fix1475: a post-link store migrates the entry to the primary form and blanks the old one', async () => {
	const store = makeStore()
	let linked = false
	const manager = new TcTokenManager({
		store,
		now: () => NOW_MS,
		resolveStorageJid: (jid) => (linked ? PEER_LID : jid),
		query: async () => issuanceResult(NOW_S)
	})
	await manager.issueTcTokenIfNeeded(PEER)
	assert.ok(store.entries.get(`tctoken:${PEER}`)?.includes('token'), 'the pre-link entry sits under the PN form')

	linked = true
	await manager.storeTcTokenFromResult(issuanceResult(NOW_S + 60), PEER)
	assert.ok(store.entries.get(`tctoken:${PEER_LID}`)?.includes('token'), 'the migrated entry sits under the primary LID form')
	assert.equal(store.entries.get(`tctoken:${PEER}`), '{}', 'the old form is blanked')
	assert.deepEqual(JSON.parse(store.entries.get('tctoken:__index')), [PEER_LID], 'the index names one slot for the peer')
	const read = await manager.readTcToken(PEER)
	assert.equal(read.timestamp, NOW_S + 60, 'the youngest token wins across forms')
})
