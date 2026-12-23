// fix310-1735-tc-token-peer-lock-sibling-chain.test.mjs —
// HB-1069 addendum 21 (batch 3.1.0 item 66):
// TcTokenManager.withPeerLock registered its chain only
// under the caller's forms and keyed depth by the first
// registered form found. With asymmetric link knowledge
// (storageFormsOf(PN)=[PN,LID], storageFormsOf(LID)=[LID])
// a third caller queued as a sibling of the first chain
// instead of behind the second, running concurrently in
// the same read-modify-write section, and the queue-depth
// cap split across form keys. One chain per peer
// equivalence class now: registration merges every touched
// chain and repoints all of its forms, and depth rides the
// merged chain.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const PN = '628111@s.whatsapp.net'
const LID = '987654@lid'
const NOW_S = 604800 * 3000
const T1 = NOW_S - 100
const TMID = NOW_S - 50
const T2 = NOW_S - 10

const flush = async () => {
	for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r))
}

const settle = async (p) => {
	try {
		return { ok: true, value: await p }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

const tokenResult = (jid, t, byte) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'tokens',
			attrs: {},
			content: [{ tag: 'token', attrs: { jid, t: String(t), type: 'trusted_contact' }, content: new Uint8Array([byte, byte, byte]) }]
		}
	]
})

class GatedStore {
	constructor() {
		this.map = new Map()
		this.log = []
		this.holdGets = false
		this.pendingGets = []
	}
	async get(key) {
		const short = key.replace('tctoken:', '')
		this.log.push(`get:${short}`)
		const captured = this.map.get(key)
		if (!this.holdGets) return captured
		return new Promise((resolve) => {
			this.pendingGets.push({ key, short, resolve: () => resolve(captured) })
		})
	}
	async set(key, value) {
		const short = key.replace('tctoken:', '')
		this.log.push(`set:${short}`)
		this.map.set(key, value)
	}
	releaseFirst() {
		const g = this.pendingGets.shift()
		if (g) g.resolve()
	}
	pendingShorts() {
		return this.pendingGets.map((g) => g.short).join(',')
	}
	entryKeys() {
		return [...this.map.keys()].filter((k) => !k.endsWith('__index')).map((k) => k.replace('tctoken:', '')).sort().join(',')
	}
	indexEntries() {
		const raw = this.map.get('tctoken:__index')
		return raw ? JSON.parse(raw).join(',') : ''
	}
}

const makeManager = (store) =>
	new TcTokenManager({
		store,
		now: () => NOW_S * 1000,
		resolveStorageJid: (jid) => jid,
		resolveIssuanceJid: (jid, toLid) => (jid === PN && toLid ? LID : undefined),
		storeTimeoutMs: 600000,
		resolverTimeoutMs: 600000
	})

const runK1 = async (symmetric) => {
	const store = new GatedStore()
	const mgr = makeManager(store)
	store.holdGets = true
	const pA = settle(mgr.storeTcTokenFromResult(tokenResult(PN, T1, 1), PN))
	await flush()
	const pB = settle(mgr.storeTcTokenFromResult(tokenResult(symmetric ? PN : LID, T2, 2), symmetric ? PN : LID))
	await flush()
	const pC = settle(mgr.storeTcTokenFromResult(tokenResult(PN, TMID, 3), PN))
	await flush()
	// Release A fully: get PN, get LID, index get.
	store.releaseFirst()
	await flush()
	store.releaseFirst()
	await flush()
	store.releaseFirst()
	await flush()
	const a = await pA
	// At this point exactly one critical section may be
	// reading: B's. A sibling C would already hold a get.
	const pendingAfterA = store.pendingShorts()
	// Drain every remaining get in arrival order.
	for (let guard = 0; guard < 50 && store.pendingGets.length > 0; guard += 1) {
		store.releaseFirst()
		await flush()
	}
	const b = await pB
	const c = await pC
	store.holdGets = false
	const readBack = await mgr.readTcToken(PN)
	return {
		a: a.ok ? a.value : a.code,
		b: b.ok ? b.value : b.code,
		c: c.ok ? c.value : c.code,
		pendingAfterA,
		keys: store.entryKeys(),
		index: store.indexEntries(),
		readTs: readBack ? readBack.timestamp : 'none',
		readByte: readBack ? readBack.token[0] : 'none'
	}
}

test('asymmetric forms serialise on one chain: the older token loses newer-wins', async () => {
	const treatment = await runK1(false)
	assert.equal(treatment.a, true)
	assert.equal(treatment.b, true)
	assert.equal(treatment.c, false, 'C serialises behind B and is refused by newer-wins')
	assert.equal(treatment.pendingAfterA, LID, 'only B is inside the critical section after A')
	// Sequential asymmetric stores leave one entry per
	// known form set (A under PN, B under LID — B cannot
	// blank a form it does not know); the defect was C's
	// concurrent landing regressing the peer's token.
	// The read resolves the newest across forms.
	assert.equal(treatment.readTs, T2, 'the peer reads B\u2019s newer token, not C\u2019s regressed one')
	assert.equal(treatment.readByte, 2)
})

test('control: symmetric forms keep the same outcome', async () => {
	const control = await runK1(true)
	assert.equal(control.c, false)
	assert.equal(control.keys, PN)
	assert.equal(control.readTs, T2)
})

const runK1Depth = async (symmetric) => {
	const store = new GatedStore()
	const mgr = makeManager(store)
	store.holdGets = true
	const head = settle(mgr.storeTcTokenFromResult(tokenResult(PN, T1, 1), PN))
	await flush()
	const queued = []
	for (let i = 0; i < 20; i += 1) {
		queued.push(settle(mgr.storeTcTokenFromResult(tokenResult(symmetric ? PN : LID, T2, 2), symmetric ? PN : LID)))
		await flush()
		queued.push(settle(mgr.storeTcTokenFromResult(tokenResult(PN, TMID, 3), PN)))
		await flush()
	}
	store.holdGets = false
	for (const g of store.pendingGets.splice(0)) g.resolve()
	await flush()
	for (const g of store.pendingGets.splice(0)) g.resolve()
	const results = await Promise.all(queued)
	await head
	return {
		refused: results.filter((r) => !r.ok && r.code === 'service/send-failed').length,
		total: results.length
	}
}

test('the queue-depth cap counts the whole peer class, not one form', async () => {
	const treatment = await runK1Depth(false)
	assert.equal(treatment.total, 40)
	assert.equal(treatment.refused, 9, '41 operations against a depth cap of 32 refuse 9')
	const control = await runK1Depth(true)
	assert.equal(control.refused, 9)
})
