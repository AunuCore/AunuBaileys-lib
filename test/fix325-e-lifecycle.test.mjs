// fix325-e-lifecycle.test.mjs — Batch 3.0.25 regression
// tests (group E, signal):
// - HB-660 add. 12 (item 116): a peer-identity pin whose
//   post-decrypt commit failed twice was discarded as
//   uncommitted, so a restart silently re-trusted a
//   different identity (TOFU lost).
// - HB-712 add. 5 (item 118): the decrypt rollback
//   snapshot failed open — two failed reads proceeded
//   without a snapshot, so a failed save left the
//   advanced session in place.
// - HB-1059 add. 3 (item 131): an operation that timed
//   out for its caller still persisted its session
//   advance when the store finally answered.
// - HB-913 add. 5 (item 130): the reseed sweep's removal
//   was cancelled by its start deadline behind a stuck
//   operation, whose late save resurrected the corpse.
// - HB-676 add. 127 (item 159): noteStoreFailure pre-read
//   a thenable's `then`, consuming the single read the
//   settle helper allows.
// - HB-609 add. 91 (item 198): non-canonical public keys
//   (bit 255 set, u >= p) passed isPublicKey everywhere.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const GROUP = '120363001@g.us'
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

const settle = async (rounds = 30) => {
	for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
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

test('HB-660 add. 12: an owed identity pin cannot be discarded by an impostor decrypt and lands at the next operation', async () => {
	const inner = new InMemorySignalStore()
	const fail = { pinSave: true }
	const store = wrapStore(inner, {
		savePeerIdentity: async (id, key) => {
			if (fail.pinSave) throw new Error('pin slot refused')
			return inner.savePeerIdentity(id, key)
		}
	})
	const a = new EngineSignalProvider(store)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await b.processPeerBundle(A_PEER, await bundleOf(a))
	const first = await b.encryptForPeer(A_PEER, enc.encode('first'))
	assert.equal(first.kind, 'pkmsg')

	// The decrypt wins its plaintext; the pin commit fails
	// twice and the pin becomes owed.
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, first.kind, first.body)), 'first')
	assert.equal(await inner.loadPeerIdentity(`${B_PEER}.1`), undefined)

	// An impostor identity for the same peer decrypts
	// against the staged pin: the mismatch arm must not
	// discard the owed pin as uncommitted.
	const impostor = new EngineSignalProvider(new InMemorySignalStore())
	await impostor.processPeerBundle(A_PEER, await bundleOf(a))
	const forged = await impostor.encryptForPeer(A_PEER, enc.encode('forged'))
	// The owed commit is retried at the head of the decrypt
	// and still fails: the decrypt refuses store-failed
	// (redelivery-safe) instead of reaching the mismatch
	// arm that used to discard the staged pin. Pre-fix:
	// identity-changed, and the pin was discarded.
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, forged.kind, forged.body)), 'signal/store-failed')

	// The slot heals: the next genuine operation commits
	// the owed pin first, and the impostor's bundle is an
	// identity change — never a fresh TOFU. Pre-fix: the
	// mismatch arm discarded the staged pin, and the
	// impostor bundle was accepted silently.
	fail.pinSave = false
	const impostorBundle = await bundleOf(impostor)
	assert.equal(await codeOf(() => a.processPeerBundle(B_PEER, impostorBundle)), 'signal/identity-changed')
	assert.ok((await inner.loadPeerIdentity(`${B_PEER}.1`)) !== undefined, 'the genuine pin landed durably')

	// A restart sees the same pin.
	const restarted = new EngineSignalProvider(inner)
	assert.equal(await codeOf(() => restarted.processPeerBundle(B_PEER, impostorBundle)), 'signal/identity-changed')

	// And the genuine peer still speaks.
	const reply = await a.encryptForPeer(B_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, reply.kind, reply.body)), 'reply')
})

test('HB-712 add. 5: a snapshot that cannot be read refuses the decrypt instead of proceeding without rollback', async () => {
	const inner = new InMemorySignalStore()
	const fail = { loads: 0 }
	const store = wrapStore(inner, {
		loadSession: async (address) => {
			if (fail.loads > 0) {
				fail.loads -= 1
				throw new Error('session slot unreadable')
			}
			return inner.loadSession(address)
		}
	})
	const a = new EngineSignalProvider(store)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))

	// Two failed reads: the snapshot's read and its retry.
	fail.loads = 2
	// Pre-fix: the decrypt proceeded snapshot-less and
	// consumed the message.
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'signal/store-failed')
	// Nothing was consumed: the redelivery decrypts.
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
})

test('HB-1059 add. 3: a timed-out decrypt does not persist its session advance when the store answers late', async () => {
	const inner = new InMemorySignalStore()
	let releaseLoad
	const loadGate = new Promise((resolve) => {
		releaseLoad = resolve
	})
	// Park the engine's own session load — the last load
	// before the decrypt's session save — so the operation
	// is abandoned while parked, and its persist checkpoint
	// is what refuses the late write. (Parking inside the
	// save itself would test the acknowledged residue: a
	// write already issued to the store cannot be recalled.)
	const probe = { loads: 0, loadsBeforeSave: -1, parkAt: -1, entered: false }
	const store = wrapStore(inner, {
		loadSession: async (address) => {
			probe.loads += 1
			if (probe.loads === probe.parkAt) {
				probe.entered = true
				await loadGate
			}
			return inner.loadSession(address)
		},
		saveSession: async (address, serialized) => {
			if (probe.loadsBeforeSave < 0) probe.loadsBeforeSave = probe.loads
			return inner.saveSession(address, serialized)
		}
	})
	const a = new EngineSignalProvider(store, { operationTimeoutMs: 5000 })
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	const second = await b.encryptForPeer(A_PEER, enc.encode('second'))

	// Dry run: count the loads a decrypt makes before its
	// session save.
	probe.loads = 0
	probe.loadsBeforeSave = -1
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	assert.ok(probe.loadsBeforeSave > 0)

	probe.loads = 0
	probe.parkAt = probe.loadsBeforeSave
	const attempt = a.decryptFromPeer(B_PEER, second.kind, second.body)
	// The caller times out while the engine load is parked.
	assert.equal(await codeOf(() => attempt), 'signal/lock-timeout')
	assert.ok(probe.entered, 'the decrypt parked at the engine load')
	releaseLoad()
	await settle()

	// The abandoned operation wrote nothing: the redelivery
	// decrypts instead of answering replayed-message.
	// Pre-fix: the late save landed and the redelivery was
	// a replay.
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, second.kind, second.body)), 'second')
})

test('HB-913 add. 5: a reseed removal queued behind a parked decrypt still removes the corpse', async () => {
	const inner = new InMemorySignalStore()
	let releaseSave
	const saveGate = new Promise((resolve) => {
		releaseSave = resolve
	})
	const gate = { armed: false, entered: false }
	const store = wrapStore(inner, {
		saveSession: async (address, serialized) => {
			if (gate.armed) {
				gate.entered = true
				await saveGate
			}
			return inner.saveSession(address, serialized)
		}
	})
	const a = new EngineSignalProvider(store, { operationTimeoutMs: 4000 })
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))

	// Park a decrypt inside its session save, then reseed.
	gate.armed = true
	const parked = a.decryptFromPeer(B_PEER, next.kind, next.body).catch(() => undefined)
	for (let i = 0; i < 100 && !gate.entered; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
	assert.ok(gate.entered, 'the decrypt is parked in its save')
	const fresh = new EngineSignalProvider(new InMemorySignalStore())
	const seed = {
		identity: await fresh.identityKeyPair(),
		registrationId: await fresh.registrationId()
	}
	const reseeded = a.reseedIdentity(seed).catch(() => undefined)
	// Park well past the removal's old start deadline (the
	// 4s operation timeout): a deadline-carrying removal
	// queued behind this decrypt is cancelled here.
	await new Promise((resolve) => setTimeout(resolve, 6500))
	releaseSave()
	// Both callers may have timed out at the 4s bound; the
	// operations themselves settle on their chains.
	await reseeded
	await parked
	await settle(60)

	// The parked decrypt's late save landed — and the queued
	// removal removed it afterwards. Pre-fix: the removal
	// was cancelled by its start deadline and the corpse
	// session survived the reseed.
	assert.equal(await inner.loadSession(`${B_PEER}.1`), undefined)
	assert.equal(await inner.loadPeerIdentity(`${B_PEER}.1`), undefined)
})

test('HB-676 add. 127: the store-failure seam settles a single-read thenable', async () => {
	let reads = 0
	let attached = false
	const thenable = {
		get then() {
			reads += 1
			if (reads > 1) return undefined
			return (_resolve, reject) => {
				attached = true
				reject(new Error('host callback failure'))
			}
		}
	}
	const inner = new InMemorySignalStore()
	const store = wrapStore(inner, {
		loadSessionPruneTombstones: async () => [{ chainId: 42, evictedThrough: 5, wholeChain: false }]
	})
	const a = new EngineSignalProvider(store, { onStoreFailure: () => thenable })
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	// The corrupt tombstone slot notes a store failure.
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	await settle(5)
	// Pre-fix: the pre-read consumed the one function-valued
	// read, so the rejection was never attached.
	assert.ok(attached, 'the thenable settlement was attached')
})

test('HB-609 add. 91: non-canonical public keys are refused at bundle, distribution, and store boundaries', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const genuine = await bundleOf(b)

	const withIdentity = (mutate) => {
		const key = new Uint8Array(genuine.identityKey)
		mutate(key)
		return { ...genuine, identityKey: key }
	}
	// Bit 255 set: the same curve point, a spelling no
	// honest encoder produces.
	assert.equal(
		await codeOf(() => a.processPeerBundle(B_PEER, withIdentity((key) => (key[32] |= 0x80)))),
		'signal/invalid-bundle'
	)
	// u = p exactly (little-endian 2^255 - 19).
	assert.equal(
		await codeOf(() =>
			a.processPeerBundle(
				B_PEER,
				withIdentity((key) => {
					key.fill(0xff, 1)
					key[1] = 0xed
					key[32] = 0x7f
				})
			)
		),
		'signal/invalid-bundle'
	)
	// Control: the genuine bundle still lands.
	await a.processPeerBundle(B_PEER, genuine)

	// Store boundary.
	const store = new InMemorySignalStore()
	const bitSet = new Uint8Array(genuine.identityKey)
	bitSet[32] |= 0x80
	assert.equal(await codeOf(() => store.savePeerIdentity(`${B_PEER}.1`, bitSet)), 'signal/invalid-record')
	await store.savePeerIdentity(`${B_PEER}.1`, genuine.identityKey)

	// Group distribution boundary.
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await sender.createGroupSession(GROUP)
	const payload = JSON.parse(dec.decode(dist.distributionMessage))
	const signing = Buffer.from(payload.signingPublicKey, 'base64')
	signing[32] |= 0x80
	payload.signingPublicKey = signing.toString('base64')
	assert.equal(
		await codeOf(() =>
			receiver.processGroupDistribution(GROUP, B_PEER, enc.encode(JSON.stringify(payload)))
		),
		'signal/invalid-distribution'
	)
	await receiver.processGroupDistribution(GROUP, B_PEER, dist.distributionMessage)
})
