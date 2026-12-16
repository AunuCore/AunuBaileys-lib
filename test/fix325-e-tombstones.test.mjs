// fix325-e-tombstones.test.mjs — Batch 3.0.25 regression
// tests (group E, signal):
// - HB-627 add. 13 (item 32): a prune-tombstone persist
//   before hydration clobbered the durable list when the
//   first post-restart operation was an encrypt-side prune.
// - HB-627 add. 14 (item 103): a shape-corrupt tombstone
//   list threw corrupt-session on every decrypt, resetting
//   a healthy session to heal an auxiliary slot.
// - HB-1059 add. 2 (item 120): the tombstone persist chain
//   queued one full-list write per eviction note, unbounded.
// - HB-627 add. 17 (item 184): tombstone chainIds accepted
//   non-canonical spellings no lookup can reach.
// - HB-627 add. 15 (item 146): the auth-state adapter
//   deduped tombstones first-wins, discarding the wider
//   duplicate verdict the memory store merges.
// Fully offline.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const settle = async (rounds = 20) => {
	for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
}

// A canonical chainId: base64 of 0x05 || u for a genuine
// curve point (u=9 is the base point; u=10 is ordinary).
const chainIdOf = (u) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 0x05
	bytes[1] = u
	return Buffer.from(bytes).toString('base64')
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

const wrapStore = (inner, overrides = {}) => ({
	loadIdentity: () => inner.loadIdentity(),
	saveIdentity: (v) => inner.saveIdentity(v),
	loadRegistrationId: () => inner.loadRegistrationId(),
	saveRegistrationId: (v) => inner.saveRegistrationId(v),
	loadPreKey: (id) => inner.loadPreKey(id),
	savePreKey: (r) => inner.savePreKey(r),
	removePreKey: (id) => inner.removePreKey(id),
	preKeyIds: () => inner.preKeyIds(),
	loadSignedPreKey: (id) => inner.loadSignedPreKey(id),
	saveSignedPreKey: (r) => inner.saveSignedPreKey(r),
	signedPreKeyIds: () => inner.signedPreKeyIds(),
	loadSession: (a) => inner.loadSession(a),
	saveSession: (a, s) => inner.saveSession(a, s),
	sessionAddresses: () => inner.sessionAddresses(),
	peerIdentityIds: () => inner.peerIdentityIds(),
	loadPeerIdentity: (id) => inner.loadPeerIdentity(id),
	savePeerIdentity: (id, k) => inner.savePeerIdentity(id, k),
	removeSession: (a) => inner.removeSession(a),
	removePeerIdentity: (id) => inner.removePeerIdentity(id),
	loadPreKeyHighWater: () => inner.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => inner.savePreKeyHighWater(m),
	loadSenderKeyState: (k) => inner.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => inner.saveSenderKeyState(k, s),
	senderKeyStateKeys: () => inner.senderKeyStateKeys(),
	loadRetiredSenderKeyIds: (k) => inner.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => inner.saveRetiredSenderKeyIds(k, ids),
	loadGroupSenderKeyHolders: (g) => inner.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => inner.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => inner.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => inner.saveSessionPruneTombstones(a, t),
	...overrides
})

const freshChainKey = () => {
	const { publicKey } = generateKeyPairSync('x25519')
	const der = publicKey.export({ type: 'spki', format: 'der' })
	const bytes = new Uint8Array(33)
	bytes[0] = 0x05
	bytes.set(der.subarray(der.length - 32), 1)
	return Buffer.from(bytes).toString('base64')
}

// Pad a stored record with extra receiving chains so the
// next provider save prunes whole chains and reports
// evictions.
const padChains = (raw) => {
	const record = JSON.parse(raw)
	const entry = Object.values(record._sessions)[0]
	const receiving = Object.values(entry._chains).filter((chain) => chain.chainType === 2).length
	for (let i = receiving; i < 67; i += 1) {
		entry._chains[freshChainKey()] = {
			chainType: 2,
			// Closed chain (no key material): the prune may
			// drop it past the 64-chain budget.
			chainKey: { counter: 5 },
			// A retained skipped slot: dropping this chain is
			// an eviction the tombstone slot must record.
			messageKeys: { 0: Buffer.from(new Uint8Array(32).fill(4)).toString('base64') }
		}
	}
	return JSON.stringify(record)
}

const livePair = async (aStore) => {
	const a = new EngineSignalProvider(aStore)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	return { a, b }
}

test('HB-627 add. 13: an encrypt-first prune after restart does not clobber durable tombstones', async () => {
	const inner = new InMemorySignalStore()
	const { b } = await livePair(inner)
	// A previous life's durable tombstone.
	await inner.saveSessionPruneTombstones(`${B_PEER}.1`, [
		{ chainId: chainIdOf(9), evictedThrough: 99, wholeChain: true }
	])
	// A fresh provider life whose first operation is an
	// encrypt (the prune path), never a decrypt. Its record
	// loads padded past the receiving-chain budget, so the
	// encrypt's save prunes whole chains and reports
	// evictions.
	const restarted = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				const raw = await inner.loadSession(address)
				return raw === undefined ? raw : padChains(raw)
			}
		})
	)
	const out = await restarted.encryptForPeer(B_PEER, enc.encode('after-restart'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, out.kind, out.body)), 'after-restart')
	await settle()

	const durable = await inner.loadSessionPruneTombstones(`${B_PEER}.1`)
	// Pre-fix: the seeded tombstone was overwritten by the
	// unhydrated map's fresh evictions alone.
	assert.ok(
		durable.some((t) => t.chainId === chainIdOf(9) && t.evictedThrough === 99 && t.wholeChain),
		'the previous life tombstone survives the encrypt-first persist'
	)
	assert.ok(durable.length > 1, 'the fresh prune evictions were persisted too')
})

test('HB-627 add. 14: a shape-corrupt tombstone list degrades instead of resetting the session', async () => {
	const inner = new InMemorySignalStore()
	const saves = []
	const failures = []
	const store = wrapStore(inner, {
		loadSessionPruneTombstones: async () => [{ chainId: 42, evictedThrough: 5, wholeChain: false }],
		saveSessionPruneTombstones: async (address, list) => {
			saves.push(list)
			return inner.saveSessionPruneTombstones(address, list)
		}
	})
	const a = new EngineSignalProvider(store, { onStoreFailure: (err) => failures.push(err.code) })
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))

	// Pre-fix: signal/corrupt-session on every decrypt.
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	await settle()
	assert.ok(failures.includes('signal/corrupt-session'), 'the corruption is surfaced on the host seam')
	assert.ok(saves.length >= 1, 'the corrupt slot is overwritten with the merged list')
	// The session is untouched: traffic continues.
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')
})

test('HB-1059 add. 2: a burst of prune notes coalesces into at most two tombstone writes', async () => {
	const inner = new InMemorySignalStore()
	let saveCalls = 0
	let releaseSave
	const saveGate = new Promise((resolve) => {
		releaseSave = resolve
	})
	const tamper = { pad: false }
	const store = wrapStore(inner, {
		loadSession: async (address) => {
			const raw = await inner.loadSession(address)
			if (raw === undefined || !tamper.pad) return raw
			return padChains(raw)
		},
		saveSessionPruneTombstones: async (address, list) => {
			saveCalls += 1
			await saveGate
			return inner.saveSessionPruneTombstones(address, list)
		}
	})
	const { a, b } = await livePair(store)
	tamper.pad = true
	// Five encrypts, each pruning padded chains and noting
	// evictions while the first tombstone write is gated.
	for (let i = 0; i < 5; i += 1) {
		const out = await a.encryptForPeer(B_PEER, enc.encode(`burst-${i}`))
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, out.kind, out.body)), `burst-${i}`)
	}
	releaseSave()
	await settle(40)
	// Pre-fix: one queued full-list write per note (>= 5).
	assert.ok(saveCalls <= 2, `expected coalesced writes, saw ${saveCalls}`)
	const durable = await inner.loadSessionPruneTombstones(`${B_PEER}.1`)
	assert.ok(durable.length > 0, 'the evictions still landed')
})

test('HB-627 add. 17: non-canonical tombstone chainIds are refused at save and degrade at load', async () => {
	const store = new InMemorySignalStore()
	assert.equal(
		await codeOf(() =>
			store.saveSessionPruneTombstones(`${B_PEER}.1`, [{ chainId: 'chain-a', evictedThrough: 5, wholeChain: false }])
		),
		'signal/invalid-record'
	)
	assert.equal(
		await codeOf(() =>
			store.saveSessionPruneTombstones(`${B_PEER}.1`, [
				{ chainId: `${chainIdOf(9)}=`, evictedThrough: 5, wholeChain: false }
			])
		),
		'signal/invalid-record',
		'surplus padding is not the canonical spelling'
	)
	await store.saveSessionPruneTombstones(`${B_PEER}.1`, [
		{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false }
	])

	// Provider load: a stored non-canonical entry degrades
	// the auxiliary slot (HB-627 add. 14) instead of
	// classifying anything.
	const inner = new InMemorySignalStore()
	const degraded = wrapStore(inner, {
		loadSessionPruneTombstones: async () => [{ chainId: 'chain-a', evictedThrough: 5, wholeChain: false }]
	})
	const { a, b } = await livePair(degraded)
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')
})

test('HB-627 add. 15: the auth-state adapter merges duplicate tombstones on save and load', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const signalStore = auth.signalStore
	await signalStore.saveSessionPruneTombstones(`${B_PEER}.1`, [
		{ chainId: chainIdOf(9), evictedThrough: 5, wholeChain: false },
		{ chainId: chainIdOf(9), evictedThrough: 9, wholeChain: true }
	])
	// Pre-fix: evictedThrough 5, wholeChain false (first-wins).
	assert.deepEqual(await signalStore.loadSessionPruneTombstones(`${B_PEER}.1`), [
		{ chainId: chainIdOf(9), evictedThrough: 9, wholeChain: true }
	])

	// A stored text carrying duplicates (a foreign/older
	// writer) merges on load the same way.
	const keys = await backend.list('')
	const tombstoneKey = keys.find((key) => key.includes('session-prune-tombstones'))
	assert.ok(tombstoneKey !== undefined)
	await backend.set(
		tombstoneKey,
		JSON.stringify([
			{ chainId: chainIdOf(10), evictedThrough: 3, wholeChain: false },
			{ chainId: chainIdOf(10), evictedThrough: 7, wholeChain: true }
		])
	)
	assert.deepEqual(await signalStore.loadSessionPruneTombstones(`${B_PEER}.1`), [
		{ chainId: chainIdOf(10), evictedThrough: 7, wholeChain: true }
	])
})
