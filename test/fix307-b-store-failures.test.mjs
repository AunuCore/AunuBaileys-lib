// fix307-b-store-failures.test.mjs — Batch B regression tests:
// store READ failures and malformed records on the engine storage
// adapter's load path (src/signal/engine-provider.ts).
//
// HB-660 add. 5: a trust-check read failure (loadPeerIdentity)
//   after a successful ratchet decrypt — or inside the engine's
//   pre-key session build — is a store failure, never a decrypt
//   failure: it must surface as signal/store-failed (which the
//   message layer does not count toward session escalation), with
//   the stored session untouched so a redelivery recovers.
// HB-660 add. 6: the same for the adapter's loadSession /
//   loadPreKey / loadSignedPreKey reads inside an engine decrypt.
// HB-800 add. 1: a malformed stored signed pre-key / one-time
//   pre-key record must fail those same decrypts with the
//   structured corrupt-record diagnosis (signal/corrupt-signed-
//   pre-key / signal/corrupt-pre-key), not a raw TypeError folded
//   into signal/decrypt-failed.
//
// Harness follows the fix303-signal style: the real
// EngineSignalProvider over an InMemorySignalStore subclass that
// injects host-store faults and record-shape damage on demand.
// Deterministic + offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const C_ID = '628333'
const D_ID = '628444'

const hasCode = (code) => (err) => err instanceof Error && err.code === code

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

/**
 * An in-memory store whose reads can be armed to throw (host store
 * flake) or to hand back damaged records (host store corruption),
 * one fault at a time.
 */
class FaultStore extends InMemorySignalStore {
	constructor() {
		super()
		/** Remaining loadPeerIdentity calls that throw. */
		this.failPeerIdentityReads = 0
		/** 1-based loadSession call number (since the counter was last reset) that throws; 0 = never. */
		this.failSessionAtCall = 0
		this.sessionLoadCalls = 0
		this.failPreKeyReads = false
		this.failSignedPreKeyReads = false
		/** null | 'no-keypair' | 'no-signature' | 'string-privkey' */
		this.spkShape = null
		this.preKeyShapeBroken = false
	}

	async loadPeerIdentity(identifier) {
		if (this.failPeerIdentityReads > 0) {
			this.failPeerIdentityReads -= 1
			throw new Error('simulated host store failure on loadPeerIdentity')
		}
		return super.loadPeerIdentity(identifier)
	}

	async loadSession(address) {
		this.sessionLoadCalls += 1
		if (this.failSessionAtCall === this.sessionLoadCalls) {
			throw new Error('simulated host store failure on loadSession')
		}
		return super.loadSession(address)
	}

	async loadPreKey(keyId) {
		if (this.failPreKeyReads) {
			throw new Error('simulated host store failure on loadPreKey')
		}
		const record = await super.loadPreKey(keyId)
		if (this.preKeyShapeBroken && record) {
			return { keyId: record.keyId }
		}
		return record
	}

	async loadSignedPreKey(keyId) {
		if (this.failSignedPreKeyReads) {
			throw new Error('simulated host store failure on loadSignedPreKey')
		}
		const record = await super.loadSignedPreKey(keyId)
		if (!record || this.spkShape === null) return record
		if (this.spkShape === 'no-keypair') {
			return { keyId: record.keyId }
		}
		if (this.spkShape === 'no-signature') {
			return {
				keyId: record.keyId,
				keyPair: { publicKey: record.keyPair.publicKey, privateKey: record.keyPair.privateKey }
			}
		}
		if (this.spkShape === 'string-privkey') {
			return {
				keyId: record.keyId,
				keyPair: {
					publicKey: record.keyPair.publicKey,
					privateKey: Buffer.from(record.keyPair.privateKey).toString('base64')
				},
				signature: record.signature
			}
		}
		return record
	}
}

/** A and B with an established ratchet session both ways; B reads its state from `bStore`. */
const establishedPair = async (bStore) => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_ID, await bundleFor(b))
	const first = await a.encryptForPeer(B_ID, enc.encode('awal'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, first.kind, first.body)), 'awal')
	const reply = await b.encryptForPeer(A_ID, enc.encode('balasan'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, reply.kind, reply.body)), 'balasan')
	return { a, b }
}

/** A fresh sender's first (pre-key) message to B, built from B's published bundle. */
const pkmsgFrom = async (bundle, plaintext) => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	await sender.processPeerBundle(B_ID, bundle)
	return sender.encryptForPeer(B_ID, enc.encode(plaintext))
}

test('HB-660 add. 5: trust-check read failure after a successful ratchet decrypt is signal/store-failed, not a decrypt failure', async () => {
	const store = new FaultStore()
	const { a, b } = await establishedPair(store)
	const msg = await a.encryptForPeer(B_ID, enc.encode('pesan penting'))
	assert.equal(msg.kind, 'msg')
	const sessionBefore = await store.loadSession(`${A_ID}.1`)
	store.failPeerIdentityReads = 1
	await assert.rejects(b.decryptFromPeer(A_ID, msg.kind, msg.body), hasCode('signal/store-failed'))
	// The session record was never stored past the failed check, so
	// the delivery is recoverable rather than lost.
	assert.equal(await store.loadSession(`${A_ID}.1`), sessionBefore)
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, msg.kind, msg.body)), 'pesan penting')
	const next = await a.encryptForPeer(B_ID, enc.encode('berikut'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, next.kind, next.body)), 'berikut')
})

test('HB-660 add. 5: trust-check read failure inside the pre-key session build is signal/store-failed', async () => {
	const store = new FaultStore()
	const b = new EngineSignalProvider(store)
	const bundle = await bundleFor(b)
	const c = new EngineSignalProvider(new InMemorySignalStore())
	await c.processPeerBundle(B_ID, bundle)
	const first = await c.encryptForPeer(B_ID, enc.encode('dari C'))
	assert.equal(first.kind, 'pkmsg')
	store.failPeerIdentityReads = 1
	await assert.rejects(b.decryptFromPeer(C_ID, first.kind, first.body), hasCode('signal/store-failed'))
	// Nothing was consumed or stored by the aborted build.
	assert.equal(await store.loadSession(`${C_ID}.1`), undefined)
	assert.ok((await store.preKeyIds()).includes(1))
	assert.equal(dec.decode(await b.decryptFromPeer(C_ID, first.kind, first.body)), 'dari C')
})

test('HB-660 add. 6: session read failure inside the ratchet decrypt is signal/store-failed', async () => {
	const store = new FaultStore()
	const { a, b } = await establishedPair(store)
	const msg = await a.encryptForPeer(B_ID, enc.encode('msg-p1'))
	assert.equal(msg.kind, 'msg')
	const sessionBefore = await store.loadSession(`${A_ID}.1`)
	// Call 1 of the decrypt is the provider's best-effort snapshot;
	// call 2 is the engine's record load — the one that must be
	// reported as a store failure.
	store.sessionLoadCalls = 0
	store.failSessionAtCall = 2
	await assert.rejects(b.decryptFromPeer(A_ID, msg.kind, msg.body), hasCode('signal/store-failed'))
	store.failSessionAtCall = 0
	assert.equal(await store.loadSession(`${A_ID}.1`), sessionBefore)
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, msg.kind, msg.body)), 'msg-p1')
	const next = await a.encryptForPeer(B_ID, enc.encode('msg-p1b'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, next.kind, next.body)), 'msg-p1b')
})

test('HB-660 add. 6: pre-key read failure inside the pre-key decrypt is signal/store-failed', async () => {
	const store = new FaultStore()
	const b = new EngineSignalProvider(store)
	const bundle = await bundleFor(b)
	const c = new EngineSignalProvider(new InMemorySignalStore())
	await c.processPeerBundle(B_ID, bundle)
	const first = await c.encryptForPeer(B_ID, enc.encode('hello-p2'))
	assert.equal(first.kind, 'pkmsg')
	store.failPreKeyReads = true
	await assert.rejects(b.decryptFromPeer(C_ID, first.kind, first.body), hasCode('signal/store-failed'))
	store.failPreKeyReads = false
	assert.ok((await store.preKeyIds()).includes(1))
	assert.equal(await store.loadSession(`${C_ID}.1`), undefined)
	assert.equal(dec.decode(await b.decryptFromPeer(C_ID, first.kind, first.body)), 'hello-p2')
})

test('HB-660 add. 6: signed pre-key read failure inside the pre-key decrypt is signal/store-failed', async () => {
	const store = new FaultStore()
	const b = new EngineSignalProvider(store)
	const bundle = await bundleFor(b)
	const d = new EngineSignalProvider(new InMemorySignalStore())
	await d.processPeerBundle(B_ID, bundle)
	const first = await d.encryptForPeer(B_ID, enc.encode('hello-p3'))
	assert.equal(first.kind, 'pkmsg')
	store.failSignedPreKeyReads = true
	await assert.rejects(b.decryptFromPeer(D_ID, first.kind, first.body), hasCode('signal/store-failed'))
	store.failSignedPreKeyReads = false
	assert.ok((await store.preKeyIds()).includes(1))
	assert.equal(dec.decode(await b.decryptFromPeer(D_ID, first.kind, first.body)), 'hello-p3')
})

test('HB-800 add. 1: stored signed pre-key without a key pair fails the pre-key decrypt as signal/corrupt-signed-pre-key', async () => {
	const store = new FaultStore()
	const b = new EngineSignalProvider(store)
	const bundle = await bundleFor(b)
	const { kind, body } = await pkmsgFrom(bundle, 'hello B')
	store.spkShape = 'no-keypair'
	await assert.rejects(b.decryptFromPeer(A_ID, kind, body), hasCode('signal/corrupt-signed-pre-key'))
	// The provider-side consumers already diagnosed the same record
	// this way; the engine path now agrees with them.
	await assert.rejects(b.generateSignedPreKey(bundle.signedPreKey.keyId), hasCode('signal/corrupt-signed-pre-key'))
	await assert.rejects(b.ownPreKeyBundle({ oneTimeCount: 0 }), hasCode('signal/corrupt-signed-pre-key'))
	// With the record whole again the same delivery decrypts: the
	// corrupt record was the only fault.
	store.spkShape = null
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, kind, body)), 'hello B')
})

test('HB-800 add. 1: stored signed pre-key with a string private key fails as signal/corrupt-signed-pre-key', async () => {
	const store = new FaultStore()
	const b = new EngineSignalProvider(store)
	const bundle = await bundleFor(b)
	const { kind, body } = await pkmsgFrom(bundle, 'hello B')
	store.spkShape = 'string-privkey'
	await assert.rejects(b.decryptFromPeer(A_ID, kind, body), hasCode('signal/corrupt-signed-pre-key'))
	store.spkShape = null
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, kind, body)), 'hello B')
})

test('HB-800 add. 1: stored signed pre-key without a signature fails as signal/corrupt-signed-pre-key at the engine boundary', async () => {
	const store = new FaultStore()
	const b = new EngineSignalProvider(store)
	const bundle = await bundleFor(b)
	const { kind, body } = await pkmsgFrom(bundle, 'hello B')
	// The engine itself never reads the signature, but the record
	// contract does: the shared shape guard now runs at the adapter
	// load too, so the damaged record is refused with the corrupt
	// diagnosis instead of flowing into the session build.
	store.spkShape = 'no-signature'
	await assert.rejects(b.decryptFromPeer(A_ID, kind, body), hasCode('signal/corrupt-signed-pre-key'))
	store.spkShape = null
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, kind, body)), 'hello B')
})

test('HB-800 add. 1: stored one-time pre-key without a key pair fails the pre-key decrypt as signal/corrupt-pre-key', async () => {
	const store = new FaultStore()
	const b = new EngineSignalProvider(store)
	const bundle = await bundleFor(b)
	const { kind, body } = await pkmsgFrom(bundle, 'hello B')
	store.preKeyShapeBroken = true
	await assert.rejects(b.decryptFromPeer(A_ID, kind, body), hasCode('signal/corrupt-pre-key'))
	store.preKeyShapeBroken = false
	assert.ok((await store.preKeyIds()).includes(bundle.oneTimePreKey.keyId))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, kind, body)), 'hello B')
})
