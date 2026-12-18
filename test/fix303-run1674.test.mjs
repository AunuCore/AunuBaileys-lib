// Fix batch 3.0.3 — run-1674 additions: defects found IN the FIX303
// fixes themselves, all in src/signal/engine-provider.ts.
//   HB-719 — the HB-693 bounded wait let two hinted operations overlap
//     on one shared device-hint field, so a trust check consulted the
//     wrong device's TOFU pin.
//   HB-720 — the HB-712 winner picker guessed the first session on a
//     `used` tie, leaving a mutated non-winner unrestored AND rolling
//     back the true winner.
//   HB-702 add. 1 — the HB-668/HB-708 guard read loadSignedPreKey
//     without a try/catch, leaking a raw host Error.
// Each test mirrors its run-1674 probe (heartbeat-tmp/run-1674/
// bughunt/t1674-*.mjs) and FAILS on the pre-fix code.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const isSignalError = (err) => err.name === 'SignalError' && typeof err.code === 'string' && err.code.startsWith('signal/')
const hasCode = (code) => (err) => isSignalError(err) && err.code === code

const bundleFor = async (provider, options = { oneTimeCount: 5 }) => {
	const bundle = await provider.ownPreKeyBundle(options)
	const identity = await provider.identityKeyPair()
	return {
		registrationId: await provider.registrationId(),
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: bundle.preKeys[0]
			? { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
			: undefined
	}
}

// ---- HB-719 ----------------------------------------------------------------

test('HB-719: concurrent hinted operations consult their own device TOFU pin, never each other\'s', async () => {
	const inner = new InMemorySignalStore()
	const log = []
	let delayA = 0
	let delayB = 0
	const store = new Proxy(inner, {
		get(target, prop) {
			if (prop === 'loadSession') {
				return async (addr) => {
					const d = addr === 'bob.2' ? delayA : addr === 'carol.3' ? delayB : 0
					if (d > 0) await sleep(d)
					return target.loadSession(addr)
				}
			}
			if (prop === 'loadPeerIdentity') {
				return async (id) => {
					log.push(id)
					return target.loadPeerIdentity(id)
				}
			}
			const v = target[prop]
			return typeof v === 'function' ? v.bind(target) : v
		}
	})
	// Pair-proof session loads (HB-625 addendum 19) make each
	// operation proof-bound; the timeout clears the proofs,
	// the 250/300ms load delays still force the interleaving
	// this test exists to create.
	const alice = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleFor(peer)
	await alice.processPeerBundle('bob.2', bundle)
	await alice.processPeerBundle('carol.3', bundle)
	log.length = 0
	// A settles AFTER B set its hint but BEFORE B's trust check runs:
	// pre-fix, B's trust check read the hint A restored (carol.1) and
	// A's own trust check read B's hint (bob.3).
	delayA = 250
	delayB = 300
	await Promise.allSettled([
		alice.encryptForPeer('bob.2', enc.encode('hello-A')),
		alice.encryptForPeer('carol.3', enc.encode('hello-B'))
	])
	await sleep(700)
	const bobIds = log.filter((id) => id.startsWith('bob.'))
	const carolIds = log.filter((id) => id.startsWith('carol.'))
	assert.ok(bobIds.includes('bob.2'), `A's trust check must consult bob.2, saw ${JSON.stringify(bobIds)}`)
	assert.equal(bobIds.includes('bob.3'), false, `A's trust check must never consult bob.3, saw ${JSON.stringify(bobIds)}`)
	assert.ok(carolIds.includes('carol.3'), `B's trust check must consult carol.3, saw ${JSON.stringify(carolIds)}`)
	assert.equal(carolIds.includes('carol.1'), false, `B's trust check must never consult carol.1, saw ${JSON.stringify(carolIds)}`)
})

// ---- HB-720 ----------------------------------------------------------------

const tryDecrypt = async (provider, peer, kind, body) => {
	try {
		return { ok: true, text: dec.decode(await provider.decryptFromPeer(peer, kind, body)) }
	} catch (err) {
		return { ok: false, code: err?.code ?? null }
	}
}

const sessionInfo = async (store, address) => {
	const raw = await store.loadSession(address)
	if (!raw) return { sessions: 0 }
	const parsed = JSON.parse(raw)
	const entries = Object.values(parsed._sessions ?? {})
	return {
		sessions: entries.length,
		used: entries.map((s) => s?.indexInfo?.used ?? null),
		pending: entries.map((s) => !!s.pendingPreKey)
	}
}

test('HB-720: on a used tie the winner is known by identity — stale and held messages both decrypt, redelivery still fails', async () => {
	const realNow = Date.now
	Date.now = () => 1_700_000_000_000
	try {
		const aliceStore = new InMemorySignalStore()
		const bobStore = new InMemorySignalStore()
		const alice = new EngineSignalProvider(aliceStore)
		const bob = new EngineSignalProvider(bobStore)

		// S1: Bob builds from Alice's bundle; pkmsg + reply.
		await bob.processPeerBundle('alice', await bundleFor(alice))
		const m0 = await bob.encryptForPeer('alice', enc.encode('hello-s1'))
		assert.equal((await tryDecrypt(alice, 'bob', m0.kind, m0.body)).ok, true)
		const r0 = await alice.encryptForPeer('bob', enc.encode('reply-s1'))
		assert.equal((await tryDecrypt(bob, 'alice', r0.kind, r0.body)).ok, true)
		// m1 under S1 (Alice->Bob, msg-type), held back.
		const m1 = await alice.encryptForPeer('bob', enc.encode('m1-under-S1'))
		assert.equal(m1.kind, 'msg')

		// Re-key 1 -> S2; pkmsg + reply; m2 under S2, held back.
		await bob.processPeerBundle('alice', await bundleFor(alice, { oneTimeCount: 5, rotateSignedPreKey: true }))
		const pk2 = await bob.encryptForPeer('alice', enc.encode('hello-s2'))
		assert.equal((await tryDecrypt(alice, 'bob', pk2.kind, pk2.body)).ok, true)
		const r1 = await alice.encryptForPeer('bob', enc.encode('reply-s2'))
		assert.equal((await tryDecrypt(bob, 'alice', r1.kind, r1.body)).ok, true)
		const pendingAfterR1 = (await sessionInfo(bobStore, 'alice.0')).pending
		const m2 = await alice.encryptForPeer('bob', enc.encode('m2-under-S2'))
		assert.equal(m2.kind, 'msg')

		// Re-key 2 -> S3; pkmsg + reply.
		await bob.processPeerBundle('alice', await bundleFor(alice, { oneTimeCount: 5, rotateSignedPreKey: true }))
		const pk3 = await bob.encryptForPeer('alice', enc.encode('hello-s3'))
		assert.equal((await tryDecrypt(alice, 'bob', pk3.kind, pk3.body)).ok, true)
		const r2 = await alice.encryptForPeer('bob', enc.encode('reply-s3'))
		assert.equal((await tryDecrypt(bob, 'alice', r2.kind, r2.body)).ok, true)

		// Stale m2 (middle session) arrives now, under a frozen clock
		// (every `used` stamp tied).
		const stale = await tryDecrypt(bob, 'alice', m2.kind, m2.body)
		assert.equal(stale.ok, true, 'stale m2 must decrypt')
		// THE HB-720 ASSERTION: the true winner (S2) must NOT have
		// been rolled back — its consumed message key stays consumed,
		// so redelivery fails exactly as under a real clock. Pre-fix
		// the redelivery succeeded (the winner was rolled back).
		const m2again = await tryDecrypt(bob, 'alice', m2.kind, m2.body)
		assert.equal(m2again.ok, false, 'm2 redelivery must fail: the winner was not rolled back')
		const pendingAfterStale = (await sessionInfo(bobStore, 'alice.0')).pending
		// S3 was created after the r1 snapshot, so only the sessions
		// that existed then are comparable — none of them may flip
		// a pendingPreKey back on (that would be a winner rollback).
		assert.deepEqual(
			pendingAfterStale.slice(0, pendingAfterR1.length),
			pendingAfterR1,
			'no session pendingPreKey may flip back on a tie'
		)
		// Fresh message under S3 must still work.
		const fresh = await alice.encryptForPeer('bob', enc.encode('fresh-S3'))
		assert.equal((await tryDecrypt(bob, 'alice', fresh.kind, fresh.body)).ok, true)
		// The held m1 under the non-winner S1 must decrypt too: the
		// restore repaired S1's ratchet step from the r2 decrypt even
		// though every `used` stamp is tied — the winner is known by
		// identity (its baseKey, returned by the engine), not by the
		// 1 ms stamp. A stamp-only fix would leave m1 failing here.
		const m1r = await tryDecrypt(bob, 'alice', m1.kind, m1.body)
		assert.equal(m1r.ok, true, 'held m1 under the restored non-winner decrypts on a tie')
	} finally {
		Date.now = realNow
	}
})

test('HB-720 control: with a real clock the restore picks the true winner (m1 OK, redelivery fails)', async () => {
	const aliceStore = new InMemorySignalStore()
	const bobStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob = new EngineSignalProvider(bobStore)
	const gap = async () => sleep(5)

	await bob.processPeerBundle('alice', await bundleFor(alice))
	const m0 = await bob.encryptForPeer('alice', enc.encode('hello-s1'))
	assert.equal((await tryDecrypt(alice, 'bob', m0.kind, m0.body)).ok, true)
	await gap()
	const r0 = await alice.encryptForPeer('bob', enc.encode('reply-s1'))
	assert.equal((await tryDecrypt(bob, 'alice', r0.kind, r0.body)).ok, true)
	await gap()
	const m1 = await alice.encryptForPeer('bob', enc.encode('m1-under-S1'))
	assert.equal(m1.kind, 'msg')
	await gap()

	await bob.processPeerBundle('alice', await bundleFor(alice, { oneTimeCount: 5, rotateSignedPreKey: true }))
	const pk2 = await bob.encryptForPeer('alice', enc.encode('hello-s2'))
	assert.equal((await tryDecrypt(alice, 'bob', pk2.kind, pk2.body)).ok, true)
	await gap()
	const r1 = await alice.encryptForPeer('bob', enc.encode('reply-s2'))
	assert.equal((await tryDecrypt(bob, 'alice', r1.kind, r1.body)).ok, true)
	await gap()
	const m2 = await alice.encryptForPeer('bob', enc.encode('m2-under-S2'))
	assert.equal(m2.kind, 'msg')
	await gap()

	await bob.processPeerBundle('alice', await bundleFor(alice, { oneTimeCount: 5, rotateSignedPreKey: true }))
	const pk3 = await bob.encryptForPeer('alice', enc.encode('hello-s3'))
	assert.equal((await tryDecrypt(alice, 'bob', pk3.kind, pk3.body)).ok, true)
	await gap()
	const r2 = await alice.encryptForPeer('bob', enc.encode('reply-s3'))
	assert.equal((await tryDecrypt(bob, 'alice', r2.kind, r2.body)).ok, true)
	await gap()

	const stale = await tryDecrypt(bob, 'alice', m2.kind, m2.body)
	assert.equal(stale.ok, true)
	const m1r = await tryDecrypt(bob, 'alice', m1.kind, m1.body)
	assert.equal(m1r.ok, true, 'held m1 under S1 decrypts: the non-winner was restored')
	const m2again = await tryDecrypt(bob, 'alice', m2.kind, m2.body)
	assert.equal(m2again.ok, false, 'm2 redelivery fails: the winner was kept')
	const fresh = await alice.encryptForPeer('bob', enc.encode('fresh-S3'))
	assert.equal((await tryDecrypt(bob, 'alice', fresh.kind, fresh.body)).ok, true)
})

// ---- HB-702 add. 1 ---------------------------------------------------------

// Batch 3.0.25 amendment (HB-976 add. 3, item 339): a
// load-throw occupant is stepped over as corrupt; with
// every keyed load throwing, the verified-empty budget
// exhausts and the terminal verdict is the structured
// corrupt-signed-pre-key refusal — still never raw.
test('HB-702 add.1: a throwing loadSignedPreKey in the re-mint guard surfaces structured, never a raw Error', async () => {
	const makeStore = (throwOnKeyedLoad) => {
		const inner = new InMemorySignalStore()
		return new Proxy(inner, {
			get(target, prop) {
				if (prop === 'loadSignedPreKey' && throwOnKeyedLoad) {
					return async (keyId) => {
						if (keyId !== undefined) throw new Error('boom-spk-load')
						return target.loadSignedPreKey(keyId)
					}
				}
				const v = target[prop]
				return typeof v === 'function' ? v.bind(target) : v
			}
		})
	}
	const provider = new EngineSignalProvider(makeStore(true))
	await assert.rejects(() => provider.generateSignedPreKey(99), hasCode('signal/corrupt-signed-pre-key'))
	// Control: a healthy store fulfils the same call.
	const healthy = new EngineSignalProvider(makeStore(false))
	const rec = await healthy.generateSignedPreKey(99)
	assert.equal(rec.keyId, 99)
})
