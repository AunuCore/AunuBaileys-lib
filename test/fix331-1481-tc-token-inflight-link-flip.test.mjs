// fix331-1481 — HB-1069 addendum 14: the tc-token
// single-flight and peer lock keyed on one resolver
// answer, so a link learned mid-concurrency split them:
// the second call missed the in-flight issuance and ran
// a second concurrent query for the same peer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const PEER = '628111@s.whatsapp.net'
const PEER_LID = '999@lid'
const NOW_MS = 1_700_000_000_000

const flush = async (rounds = 8) => {
	for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('fix1481: a link flip mid-issuance keeps one shared issuance', async () => {
	const entries = new Map()
	let linked = false
	let concurrent = 0
	let maxConcurrent = 0
	let queries = 0
	const gates = []
	const manager = new TcTokenManager({
		store: {
			get: async (key) => entries.get(key),
			set: async (key, value) => {
				entries.set(key, value)
			}
		},
		now: () => NOW_MS,
		resolveStorageJid: (jid) => (linked ? PEER_LID : jid),
		query: async () => {
			queries += 1
			concurrent += 1
			maxConcurrent = Math.max(maxConcurrent, concurrent)
			await new Promise((resolve) => gates.push(resolve))
			concurrent -= 1
			return node('iq', { type: 'result' }, [])
		}
	})
	const first = manager.issueTcTokenIfNeeded(PEER)
	await flush()
	assert.equal(queries, 1, 'the first issuance is in flight')
	linked = true
	const second = manager.issueTcTokenIfNeeded(PEER)
	await flush()
	assert.equal(queries, 1, 'the post-flip call joins the in-flight issuance instead of querying again')
	assert.equal(maxConcurrent, 1, 'no concurrent second query')
	for (const release of gates.splice(0)) release()
	assert.equal(await first, false)
	assert.equal(await second, false)
	const peerKeys = [...entries.keys()].filter((key) => !key.endsWith('__index'))
	assert.equal(peerKeys.length, 1, 'one store slot for the peer after the flip')
})

test('fix1481 control: without a flip concurrent calls already share one issuance', async () => {
	let queries = 0
	const gates = []
	const manager = new TcTokenManager({
		store: { get: async () => undefined, set: async () => {} },
		now: () => NOW_MS,
		query: async () => {
			queries += 1
			await new Promise((resolve) => gates.push(resolve))
			return node('iq', { type: 'result' }, [])
		}
	})
	const first = manager.issueTcTokenIfNeeded(PEER)
	await flush()
	const second = manager.issueTcTokenIfNeeded(PEER)
	await flush()
	assert.equal(queries, 1)
	for (const release of gates.splice(0)) release()
	await first
	await second
})
