// fix329-fix1347 — HB-1070 addendum 8: the per-peer
// tc-token lock queue had no depth bound (only the
// distinct-peer cap), so N calls for one peer behind a
// hung head queued N unbounded promises. A peer now
// admits at most MAX_TC_TOKEN_PEER_QUEUE_DEPTH queued
// operations; the excess refuses structured
// service/send-failed while the admitted ones still
// settle once the head clears.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager, MAX_TC_TOKEN_PEER_QUEUE_DEPTH } from '../dist/esm/services/chats.js'

const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const issuanceResult = (t) => node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t) }, new Uint8Array([1, 2, 3, 4]))])])
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }

class GatedStore {
	constructor() { this.entries = new Map(); this.gate = null; this.gateKey = null }
	armGate(key) { this.gateKey = key; this.gate = new Promise((r) => { this.release = r }) }
	async get(key) {
		if (this.gate !== null && key === this.gateKey) { const g = this.gate; this.gate = null; await g }
		return this.entries.get(key)
	}
	async set(key, value) { this.entries.set(key, value) }
}

test('HB-1070 add. 8: the same-peer queue refuses structured past the depth bound', async () => {
	const PEER = '628111@s.whatsapp.net'
	const store = new GatedStore()
	const manager = new TcTokenManager({ store, now: () => NOW_MS, storeTimeoutMs: 60_000, query: async () => issuanceResult(NOW_S) })
	store.armGate(`tctoken:${PEER}`)
	const N = MAX_TC_TOKEN_PEER_QUEUE_DEPTH + 8
	let settled = 0
	let refused = 0
	let refusedStructured = 0
	const pending = []
	for (let i = 0; i < N; i++) {
		pending.push(manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100), PEER).then(
			() => { settled += 1 },
			(err) => { settled += 1; refused += 1; if (err && err.code === 'service/send-failed') refusedStructured += 1 }
		))
	}
	await flush()
	assert.equal(settled, 8, 'only the excess settled while the head is hung')
	assert.equal(refused, 8)
	assert.equal(refusedStructured, 8, 'every excess refusal is the structured send-failed')
	store.release()
	await Promise.all(pending)
	assert.equal(settled, N, 'the admitted operations all settle after the head clears')
	assert.equal(refused, 8, 'no admitted operation was refused')
})

test('HB-1070 add. 8: a queue under the bound never refuses', async () => {
	const PEER = '628111@s.whatsapp.net'
	const store = new GatedStore()
	const manager = new TcTokenManager({ store, now: () => NOW_MS, storeTimeoutMs: 60_000, query: async () => issuanceResult(NOW_S) })
	store.armGate(`tctoken:${PEER}`)
	let settled = 0
	let refused = 0
	const pending = []
	for (let i = 0; i < MAX_TC_TOKEN_PEER_QUEUE_DEPTH; i++) {
		pending.push(manager.storeTcTokenFromResult(issuanceResult(NOW_S - 100), PEER).then(
			() => { settled += 1 },
			() => { settled += 1; refused += 1 }
		))
	}
	await flush()
	assert.equal(settled, 0, 'nothing settled or refused while the head is hung')
	store.release()
	await Promise.all(pending)
	assert.equal(settled, MAX_TC_TOKEN_PEER_QUEUE_DEPTH)
	assert.equal(refused, 0)
})
