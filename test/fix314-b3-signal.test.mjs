// fix314-b3-signal.test.mjs — Batch B3 regression tests for release
// 3.0.14 (signal cluster, heartbeat run-2549):
// - HB-1004 add. 48: existingIdentity in seed/reseed was compared
//   raw (each field read twice, never validated), so a getter that
//   changed between reads made a divergent stored identity compare
//   equal and the HB-967 heal / reseed became a no-op serving the
//   divergent identity; a malformed stored identity escaped seed
//   as store-failed instead of corrupt-identity. The ciphertext
//   body was also aliased live into the queued decrypt, so
//   mutating it after the call broke a genuine message.
// - HB-1017: a store record whose keyId differed from the
//   requested id was never checked — bundle reuse published an
//   unstored id and generateSignedPreKey returned another id
//   without minting the requested one.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const hasCode = (code) => (err) => err instanceof Error && err.code === code
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

const freshIdentity = async () => {
	const p = new EngineSignalProvider(new InMemorySignalStore())
	return { identity: await p.identityKeyPair(), registrationId: await p.registrationId() }
}

// Store whose loadIdentity splices: the first two reads per field
// answer the seed, later reads answer a divergent identity. A
// one-read snapshot sees the seed; the old double-read compare
// also saw the seed, then served the divergent identity.
const spliceStore = (seed, other) => {
	class SpliceIdentityStore extends InMemorySignalStore {
		reads = { pub: 0, priv: 0 }
		async loadIdentity() {
			const s = this
			return {
				get publicKey() {
					s.reads.pub += 1
					return s.reads.pub <= 2 ? seed.identity.publicKey : other.identity.publicKey
				},
				get privateKey() {
					s.reads.priv += 1
					return s.reads.priv <= 2 ? seed.identity.privateKey : other.identity.privateKey
				}
			}
		}
		async loadRegistrationId() {
			return seed.registrationId
		}
	}
	return new SpliceIdentityStore()
}

test('HB-1004 add. 48: seedIdentity snapshots the stored identity once; getter splice cannot defeat the heal', async () => {
	const seed = await freshIdentity()
	const other = await freshIdentity()
	const store = spliceStore(seed, other)
	const p = new EngineSignalProvider(store)
	await p.seedIdentity(seed)
	const served = await p.identityKeyPair()
	assert.ok(eq(served.publicKey, seed.identity.publicKey), 'served identity is the seed, not the spliced divergent one')
	assert.ok(!eq(served.publicKey, other.identity.publicKey))

	// Control: a plain divergent stored identity still heals.
	const plainStore = new InMemorySignalStore()
	await plainStore.saveIdentity(other.identity)
	await plainStore.saveRegistrationId(seed.registrationId)
	const plain = new EngineSignalProvider(plainStore)
	await plain.seedIdentity(seed)
	assert.ok(eq((await plain.identityKeyPair()).publicKey, seed.identity.publicKey))
})

test('HB-1004 add. 48: malformed stored identity fails seed as corrupt-identity, not store-failed', async () => {
	const seed = await freshIdentity()
	class BadStore extends InMemorySignalStore {
		async loadIdentity() {
			return { publicKey: null, privateKey: seed.identity.privateKey }
		}
		async loadRegistrationId() {
			return seed.registrationId
		}
	}
	const p = new EngineSignalProvider(new BadStore())
	await assert.rejects(p.seedIdentity(seed), hasCode('signal/corrupt-identity'))
})

test('HB-1004 add. 48: reseedIdentity snapshots the stored identity once; getter splice cannot force a no-op', async () => {
	const seed = await freshIdentity()
	const other = await freshIdentity()
	const store = spliceStore(seed, other)
	store.loadSignedPreKey = async () => undefined
	const p = new EngineSignalProvider(store)
	await p.reseedIdentity(seed)
	const served = await p.identityKeyPair()
	assert.ok(eq(served.publicKey, seed.identity.publicKey), 'served identity is the seed, not the spliced divergent one')

	// Control: a plain divergent stored identity is replaced.
	const plainStore = new InMemorySignalStore()
	await plainStore.saveIdentity(other.identity)
	await plainStore.saveRegistrationId(seed.registrationId)
	const plain = new EngineSignalProvider(plainStore)
	await plain.reseedIdentity(seed)
	assert.ok(eq((await plain.identityKeyPair()).publicKey, seed.identity.publicKey))
})

test('HB-1004 add. 48: decryptFromGroup copies the body at the call boundary', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await sender.createGroupSession('g-b3')
	const recv = new EngineSignalProvider(new InMemorySignalStore())
	await recv.processGroupDistribution('g-b3', '628111.1', dist.distributionMessage)
	const body1 = await sender.encryptForGroup('g-b3', enc.encode('hello'))
	assert.equal(dec.decode(await recv.decryptFromGroup('g-b3', '628111.1', body1)), 'hello')

	const body2 = await sender.encryptForGroup('g-b3', enc.encode('world'))
	const pending = recv.decryptFromGroup('g-b3', '628111.1', body2)
	body2.fill(0)
	assert.equal(dec.decode(await pending), 'world', 'mutating the caller array after the call must not break the decrypt')
})

test('HB-1004 add. 48: decryptFromPeer copies the body at the call boundary', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bob.ownPreKeyBundle({ oneTimeCount: 1 })
	await alice.processPeerBundle('628222.1', {
		registrationId: await bob.registrationId(),
		identityKey: (await bob.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const m1 = await alice.encryptForPeer('628222.1', enc.encode('hi'))
	assert.equal(dec.decode(await bob.decryptFromPeer('628111.1', m1.kind, m1.body)), 'hi')

	const m2 = await alice.encryptForPeer('628222.1', enc.encode('again'))
	const pending = bob.decryptFromPeer('628111.1', m2.kind, m2.body)
	m2.body.fill(0)
	assert.equal(dec.decode(await pending), 'again', 'mutating the caller array after the call must not break the decrypt')
})

test('HB-1017: bundle reuse refuses a record naming another keyId and mints instead', async () => {
	class MismatchStore extends InMemorySignalStore {
		mismatch = false
		async loadPreKey(id) {
			const r = await super.loadPreKey(id)
			if (!r || !this.mismatch) return r
			return { ...r, keyId: r.keyId + 999 }
		}
	}
	const store = new MismatchStore()
	const p = new EngineSignalProvider(store)
	const opts = { oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628333.1' }
	const first = await p.ownPreKeyBundle(opts)
	const firstId = first.preKeys[0].keyId
	// Control: plain reuse re-offers the same stored id.
	const control = await p.ownPreKeyBundle(opts)
	assert.equal(control.preKeys[0].keyId, firstId)

	store.mismatch = true
	const reused = await p.ownPreKeyBundle(opts)
	const publishedId = reused.preKeys[0].keyId
	assert.notEqual(publishedId, firstId + 999, 'the mismatched record id must never be published')
	assert.ok((await store.preKeyIds()).includes(publishedId), 'published id is actually stored (fresh mint)')
})

test('HB-1017: generateSignedPreKey refuses a record naming another keyId', async () => {
	const plain = new EngineSignalProvider(new InMemorySignalStore())
	const genuine = await plain.generateSignedPreKey(7)
	assert.equal(genuine.keyId, 7, 'control: plain generate returns the requested id')

	class MismatchSpk extends InMemorySignalStore {
		async loadSignedPreKey(id) {
			const r = await super.loadSignedPreKey(id)
			if (!r || id === undefined) return r
			return { ...r, keyId: r.keyId + 100 }
		}
	}
	const store = new MismatchSpk()
	const p = new EngineSignalProvider(store)
	await p.identityKeyPair()
	const current = await store.loadSignedPreKey()
	await store.saveSignedPreKey({ ...current, keyId: 7 })
	await assert.rejects(p.generateSignedPreKey(7), hasCode('signal/corrupt-signed-pre-key'))
})

test('HB-1017: engine adapter refuses pre-key / signed-pre-key records naming another keyId', async () => {
	const setup = async (store) => {
		const alice = new EngineSignalProvider(new InMemorySignalStore())
		const bob = new EngineSignalProvider(store)
		const bundle = await bob.ownPreKeyBundle({ oneTimeCount: 1 })
		await alice.processPeerBundle('628222.1', {
			registrationId: await bob.registrationId(),
			identityKey: (await bob.identityKeyPair()).publicKey,
			signedPreKey: {
				keyId: bundle.signedPreKey.keyId,
				publicKey: bundle.signedPreKey.keyPair.publicKey,
				signature: bundle.signedPreKey.signature
			},
			oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
		})
		const msg = await alice.encryptForPeer('628222.1', enc.encode('hi'))
		return { bob, msg }
	}

	class MismatchPreKey extends InMemorySignalStore {
		mismatch = false
		async loadPreKey(id) {
			const r = await super.loadPreKey(id)
			if (!r || !this.mismatch) return r
			return { ...r, keyId: r.keyId + 999 }
		}
	}
	const preStore = new MismatchPreKey()
	const pre = await setup(preStore)
	preStore.mismatch = true
	await assert.rejects(pre.bob.decryptFromPeer('628111.1', pre.msg.kind, pre.msg.body), hasCode('signal/corrupt-pre-key'))

	class MismatchSigned extends InMemorySignalStore {
		mismatch = false
		async loadSignedPreKey(id) {
			const r = await super.loadSignedPreKey(id)
			if (!r || id === undefined || !this.mismatch) return r
			return { ...r, keyId: r.keyId + 100 }
		}
	}
	const spkStore = new MismatchSigned()
	const spk = await setup(spkStore)
	spkStore.mismatch = true
	await assert.rejects(
		spk.bob.decryptFromPeer('628111.1', spk.msg.kind, spk.msg.body),
		hasCode('signal/corrupt-signed-pre-key')
	)
})
