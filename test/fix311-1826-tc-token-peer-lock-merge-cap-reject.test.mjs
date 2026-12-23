// fix311-1826 — HB-1069 addendum 25: a peer-lock merge
// rejected by the depth cap had already marked the old
// chains mergedInto, leaking both peerLocks entries with
// frozen depth forever. The cap is now judged before any
// chain is mutated. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_S = 1_800_000_000
const PN = '628111@s.whatsapp.net'
const LID = '987654@lid'
const flush = async () => {
	for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r))
}
const tokenResult = (byte) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'tokens',
			attrs: {},
			content: [{ tag: 'token', attrs: { type: 'trusted_contact', t: String(NOW_S) }, content: new Uint8Array([byte, byte, byte]) }]
		}
	]
})

test('fix1826: a cap-rejected merge leaves no leaked peer chains', async () => {
	const map = new Map()
	let holdGets = true
	const pendingGets = []
	const store = {
		async get(key) {
			const captured = map.get(key)
			if (!holdGets) return captured
			return new Promise((resolve) => pendingGets.push(() => resolve(captured)))
		},
		async set(key, value) {
			map.set(key, value)
		}
	}
	let linked = false
	const manager = new TcTokenManager({
		store,
		now: () => NOW_S * 1000,
		resolveStorageJid: (jid) => jid,
		resolveIssuanceJid: (jid, toLid) => (linked && jid === PN && toLid ? LID : undefined),
		storeTimeoutMs: 600_000,
		resolverTimeoutMs: 600_000
	})
	const settle = async (promise) => {
		try {
			return { ok: true, value: await promise }
		} catch (err) {
			return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
		}
	}

	// Two separate chains, depth 16 each, gated inside the store.
	const queued = []
	for (let i = 0; i < 16; i += 1) {
		queued.push(settle(manager.storeTcTokenFromResult(tokenResult(1), PN)))
		await flush()
		queued.push(settle(manager.storeTcTokenFromResult(tokenResult(2), LID)))
		await flush()
	}

	// The link is learned; the merging call sums depth 32 and
	// must refuse without mutating either chain.
	linked = true
	const merge = await settle(manager.storeTcTokenFromResult(tokenResult(3), PN))
	assert.equal(merge.ok, false, 'the merge refuses at the depth cap')
	assert.equal(merge.code, 'service/send-failed')

	holdGets = false
	for (const release of pendingGets.splice(0)) release()
	await flush()
	for (const release of pendingGets.splice(0)) release()
	await Promise.all(queued)
	await flush()

	// A leaked chain would keep depth 16 frozen, refusing the
	// 17th concurrent same-peer operation; a clean manager
	// admits all 17 (cap is 32).
	linked = false
	holdGets = true
	const second = []
	for (let i = 0; i < 17; i += 1) {
		second.push(settle(manager.storeTcTokenFromResult(tokenResult(4), PN)))
		await flush()
	}

	holdGets = false
	for (const release of pendingGets.splice(0)) release()
	await flush()
	for (const release of pendingGets.splice(0)) release()
	const results = await Promise.all(second)
	assert.equal(results.filter((entry) => !entry.ok).length, 0, 'no frozen depth refuses later work')
})
