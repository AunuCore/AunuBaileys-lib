// fix313-c-signal-store.test.mjs — Batch C regression tests for
// release 3.0.13 (signal / store / migration cluster):
// - HB-625 add. 5: an EMPTY serialized session string passed both
//   stores' saveSession guards and poisoned a working session —
//   both stores now reject it at the save boundary.
// - HB-695 add. 6: the retired sender-key id map grew without
//   bound on the HYDRATION path (a host store answering [] for
//   every sender) while only the rotation path applied the
//   1,000-key cap.
// - HB-725 add. 2: a cross-instance enforceCap trim chose a live
//   sibling instance's just-saved record as its first victim
//   (never-written age 0); keys appearing after this instance's
//   baseline now age as fresh.
// - HB-913 add. 2: a peer operation joining an in-flight reseed
//   deadlocked against the reseed sweep's peer-chain removals
//   until its own operation timeout fired.
// - HB-913 add. 3: the reseed sweep enumerated session addresses
//   once, so a session created mid-sweep was never removed.
// - HB-956: SingleFileKeyValueStore.loadMap()/persistWrite()
//   retried read+parse forever under a sibling writer's renames;
//   both loops are now bounded by a deadline + structured error.
// - HB-966: migration dropped the legacy pre-key counter, so a
//   migration with zero surviving pre-key files seeded no
//   high-water mark and the provider re-minted published ids.
// - HB-967: a creds-vs-signal-store identity divergence left by a
//   crash between the two pairing writes was never detected at
//   load; a first-touch seed now heals it.
// - HB-975: applyMigration dereferenced a hand-built result
//   without shape validation, throwing raw TypeErrors after
//   partial writes; the shape is validated before any write.
// - HB-976: bootstrap accepted a stored signed pre-key signed by
//   a different identity without verifying it; it now verifies
//   and heals at bootstrap like the other load sites.
// HB-680 add. 1 is verification-only for this batch: its fix was
// already in-tree and its regression tests live in
// fix310-a2-signal.test.mjs (run alongside this file).
// Fully offline; temp dirs only.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// HB-625 addendum 19: saves prove the record shape, so valid
// saves below carry a genuine serialized session.
const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return sa.loadSession('628222.0')
}
const SESSION_TEXT = await genuineSessionText()
import { MemoryAuthKeyValueStore, SingleFileKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const enc = new TextEncoder()
const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err instanceof Error && err.code === code

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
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

/** Full SignalStore delegation wrapper (fix306 pattern) plus the enumeration slots the reseed sweep needs. */
const wrapStore = (base, overrides = {}) => ({
	loadIdentity: () => base.loadIdentity(),
	saveIdentity: (id) => base.saveIdentity(id),
	loadRegistrationId: () => base.loadRegistrationId(),
	saveRegistrationId: (id) => base.saveRegistrationId(id),
	loadPreKey: (id) => base.loadPreKey(id),
	savePreKey: (r) => base.savePreKey(r),
	removePreKey: (id) => base.removePreKey(id),
	preKeyIds: () => base.preKeyIds(),
	loadSignedPreKey: (id) => base.loadSignedPreKey(id),
	saveSignedPreKey: (r) => base.saveSignedPreKey(r),
	signedPreKeyIds: () => base.signedPreKeyIds(),
	loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
	loadSession: (a) => base.loadSession(a),
	saveSession: (a, s) => base.saveSession(a, s),
	removeSession: (a) => base.removeSession(a),
	sessionAddresses: () => base.sessionAddresses(),
	loadPeerIdentity: (i) => base.loadPeerIdentity(i),
	savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
	removePeerIdentity: (i) => base.removePeerIdentity(i),
	peerIdentityIds: () => base.peerIdentityIds(),
	loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
	loadSenderKeyState: (k) => base.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
	...overrides
})

const freshSeed = async (registrationId) => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	return { identity: await donor.identityKeyPair(), registrationId }
}

// ---- HB-625 addendum 5: empty serialized session rejected at save -----------

test('HB-625 add. 5: the in-memory store rejects an empty serialized session and keeps the working one', async () => {
	const store = new InMemorySignalStore()
	await store.saveSession('bob.1', SESSION_TEXT)
	await assert.rejects(() => store.saveSession('bob.1', ''), hasCode('signal/invalid-record'))
	assert.equal(await store.loadSession('bob.1'), SESSION_TEXT, 'the working session was not overwritten by the empty string')
	// Control: the non-string case (addendum 1) still rejects the same way.
	await assert.rejects(() => store.saveSession('bob.1', 42), hasCode('signal/invalid-record'))
})

test('HB-625 add. 5: the auth-state adapter rejects an empty serialized session and keeps the working one', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveSession('bob.1', SESSION_TEXT)
	await assert.rejects(() => auth.signalStore.saveSession('bob.1', ''), hasCode('auth-state/invalid-record'))
	assert.equal(await auth.signalStore.loadSession('bob.1'), SESSION_TEXT, 'the working session was not overwritten by the empty string')
	await assert.rejects(() => auth.signalStore.saveSession('bob.1', 42), hasCode('auth-state/invalid-record'))
})

// ---- HB-695 addendum 6: hydration path caps the retired map -----------------

test('HB-695 add. 6: a store answering [] for every sender cannot grow the retired map past 1,000 keys', async () => {
	const receiverStore = wrapStore(new InMemorySignalStore(), { loadRetiredSenderKeyIds: async () => [] })
	const receiver = new EngineSignalProvider(receiverStore)
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	for (let i = 0; i < 1005; i += 1) {
		await receiver.processGroupDistribution(GROUP, `628${10000 + i}`, distributionMessage)
	}

	const retiredMap = receiver['retiredSenderKeyIds']
	assert.ok(retiredMap.size <= 1000, `retired map holds ${retiredMap.size} keys, past its own 1,000 cap`)
	assert.ok(receiver['retiredHydrated'].size <= 1000, 'the hydration memo stays capped too')
})

// ---- HB-725 addendum 2: cross-instance trim spares a sibling's fresh save ---

test('HB-725 add. 2: a trim in instance A does not evict the record instance B just saved on the shared backend', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const a = makeAuthStateFromStore(backend)
	const b = makeAuthStateFromStore(backend)
	const pad = (n) => `s${String(n).padStart(4, '0')}`
	for (let i = 0; i < 2000; i += 1) {
		await a.signalStore.saveSession(pad(i), SESSION_TEXT)
	}

	await b.signalStore.saveSession('a0000', SESSION_TEXT)
	assert.ok(await b.signalStore.loadSession('a0000'), "B's record is present right after its save")
	await a.signalStore.saveSession('z9999', SESSION_TEXT)
	assert.ok(await b.signalStore.loadSession('a0000'), "B's just-saved record survives A's cross-instance trim")
	assert.ok(await a.signalStore.loadSession('z9999'), "A's own just-saved record survives")
	assert.equal(a.evictionCounts().session, 1, 'A trimmed exactly one of its own oldest records')
	assert.equal(b.evictionCounts().session, 1, 'B trimmed exactly one record for its own over-cap save')
	assert.equal((await backend.list('default:session:')).length, 2000, 'the collection ends exactly at its cap')
})

// ---- HB-913 addendum 2: no wait cycle between reseed sweep and peer ops -----

test('HB-913 add. 2: a peer operation during a reseed does not deadlock against the sweep', async () => {
	const baseA = new InMemorySignalStore()
	let delayIdentitySave = false
	const storeA = wrapStore(baseA, {
		saveIdentity: async (id) => {
			if (delayIdentitySave) await sleep(300)
			return baseA.saveIdentity(id)
		}
	})
	const alice = new EngineSignalProvider(storeA, { operationTimeoutMs: 4000 })
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(B_ID, await bundleFor(bob))
	await bob.processPeerBundle(A_ID, await bundleFor(alice, 600))

	delayIdentitySave = true
	const reseedP = alice.reseedIdentity(await freshSeed(777))
	// Starts while the reseed is in flight and calls ensureIdentity
	// from inside its peer chain: pre-fix it joined the reseed, the
	// sweep's removal queued behind it on the same chain, and only
	// its operation timeout (signal/lock-timeout) broke the cycle.
	const message = await alice.encryptForPeer(B_ID, enc.encode('raced message'))
	assert.ok(message.body.length > 0, 'the raced encrypt completed instead of timing out')
	await reseedP
	assert.deepEqual(await baseA.sessionAddresses(), [], 'the sweep removed the old-identity session after the raced operation')
})

// ---- HB-913 addendum 3: the sweep re-enumerates -----------------------------

test('HB-913 add. 3: a session created mid-sweep is removed by the re-enumeration pass', async () => {
	// A serialized session captured from an unrelated pair: the
	// sweep only enumerates and removes, so its bytes are inert
	// here — what matters is that the address appears mid-sweep.
	const p = new EngineSignalProvider(new InMemorySignalStore())
	const qStore = new InMemorySignalStore()
	const q = new EngineSignalProvider(qStore)
	await q.processPeerBundle(A_ID, await bundleFor(p))
	const [qAddress] = await qStore.sessionAddresses()
	const foreignSerialized = await qStore.loadSession(qAddress)
	assert.ok(foreignSerialized)

	const baseA = new InMemorySignalStore()
	let armed = true
	const storeA = wrapStore(baseA, {
		sessionAddresses: async () => {
			const current = await baseA.sessionAddresses()
			if (armed) {
				armed = false
				// A first-contact bundle saving its session while the
				// sweep is between enumeration and removal.
				await baseA.saveSession('628333.1', foreignSerialized)
			}

			return current
		}
	})
	const alice = new EngineSignalProvider(storeA)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle(B_ID, await bundleFor(bob))
	await alice.reseedIdentity(await freshSeed(888))
	assert.equal(await baseA.loadSession('628333.1'), undefined, 'the mid-sweep session was swept by a later pass')
	assert.deepEqual(await baseA.sessionAddresses(), [], 'no old-identity session survives the reseed')
})

// ---- HB-956: loadMap / persistWrite retry loops are bounded -----------------

test('HB-956: a fresh reader under continuous sibling renames fails with auth-state/load-timeout instead of spinning', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix313-hb956-'))
	try {
		const file = path.join(dir, 'auth.json')
		const entries = {}
		const filler = 'x'.repeat(1024)
		for (let i = 0; i < 1000; i += 1) {
			entries[`key${i}`] = filler
		}

		entries['probe'] = 'probe-value'
		const content = JSON.stringify({ version: 1, entries })
		await fs.writeFile(file, content)

		// The renaming writer is a raw tmp+rename loop (an
		// external writer on the same path, renaming far faster
		// than a store writer's lock+fsync cycle): loadMap runs
		// WITHOUT the file lock, so its stamp window is exposed to
		// every rename, whoever issues it.
		// HB-956 CI flake: re-writing the whole multi-MB file per
		// hammer cycle made the rename rate comparable to the
		// reader's stat-read-parse window, so on a fast CI disk
		// all 30 attempts slipped through a gap and none hit the
		// deadline; pre-writing batches had the same duty-cycle
		// problem (the batch write dwarfed the rename phase).
		// Instead flip the file between two pre-written inodes:
		// rename(tmp, file) installs the other inode, link(file,
		// tmp) recreates the spare name for the next flip. The
		// file is always present with the true content, but its
		// inode alternates every few dozen microseconds — orders
		// of magnitude faster than any read window — so every
		// retry is hit and the deadline fires deterministically.
		const tmpB = `${file}.tmp-hammer-b`
		const tmpC = `${file}.tmp-hammer-c`
		await fs.writeFile(tmpB, content)
		await fs.writeFile(tmpC, content)
		let writing = true
		const hammer = (async () => {
			let spare = tmpB
			while (writing) {
				await fs.rename(spare, file)
				await fs.link(file, spare)
				spare = spare === tmpB ? tmpC : tmpB
			}
		})()

		let sawLoadTimeout = false
		try {
			for (let attempt = 0; attempt < 30 && !sawLoadTimeout; attempt += 1) {
				const reader = new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 300 })
				try {
					const value = await reader.get('probe')
					assert.equal(value, 'probe-value', 'every successful read returns the true value')
				} catch (err) {
					if (hasCode('auth-state/load-timeout')(err)) {
						sawLoadTimeout = true
					} else {
						throw err
					}
				}
			}
		} finally {
			writing = false
			await hammer
		}

		assert.ok(sawLoadTimeout, 'at least one fresh read hit the structured load-timeout deadline instead of re-reading forever')
		const calm = new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 300 })
		assert.equal(await calm.get('probe'), 'probe-value', 'reads succeed again once the writers stop')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

// ---- HB-966: the legacy pre-key counter seeds the high-water mark -----------

const convertWithCreds = async (t, mutateCreds, extraFiles = {}) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix313-hb966-'))
	t.after(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})
	const creds = JSON.parse(await fs.readFile(FIXTURE_CREDS, 'utf8'))
	// HB-625 addendum 19: migration pre-validates pair
	// consistency, so the fixture carries genuine pairs.
	const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
	const genuineIdentity = await genuineProvider.identityKeyPair()
	const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
	const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	creds.signedIdentityKey = {
		public: { type: 'Buffer', data: [...genuineIdentity.publicKey.slice(1)] },
		private: { type: 'Buffer', data: [...genuineIdentity.privateKey] }
	}
	creds.noiseKey = {
		public: { type: 'Buffer', data: [...genuineNoise.publicKey.slice(1)] },
		private: { type: 'Buffer', data: [...genuineNoise.privateKey] }
	}
	creds.signedPreKey = {
		keyId: genuineBundle.signedPreKey.keyId,
		keyPair: {
			public: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.publicKey.slice(1)] },
			private: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.privateKey] }
		},
		signature: { type: 'Buffer', data: [...genuineBundle.signedPreKey.signature] }
	}
	mutateCreds(creds)
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
	for (const [name, content] of Object.entries(extraFiles)) {
		await fs.writeFile(path.join(dir, name), content)
	}

	return convertLegacyAuthState(dir)
}

test('HB-966: a migration with zero surviving pre-key files still seeds the high-water mark from nextPreKeyId', async (t) => {
	const result = await convertWithCreds(t, (creds) => {
		creds.nextPreKeyId = 542
	})
	assert.equal(result.nextPreKeyId, 542, 'the converter carries the legacy counter in the result')
	const signalStore = new InMemorySignalStore()
	await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore })
	assert.equal(await signalStore.loadPreKeyHighWater(), 541, 'the mark covers every id the legacy life already issued (nextPreKeyId - 1)')
})

test('HB-966: the seed is the higher of the stored ids and the counter floor', async (t) => {
	// HB-625 addendum 19: migrated pre-keys are consistency-
	// checked, so the surviving file carries a genuine pair.
	const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
	const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
	const genuinePreKey = genuineBundle.preKeys[0]
	const preKeyFile = JSON.stringify({
		public: Buffer.from(genuinePreKey.keyPair.publicKey.slice(1)).toString('base64'),
		private: Buffer.from(genuinePreKey.keyPair.privateKey).toString('base64')
	})
	const counterWins = await convertWithCreds(
		t,
		(creds) => {
			creds.nextPreKeyId = 542
		},
		{ 'pre-key-500.json': preKeyFile }
	)
	const storeA = new InMemorySignalStore()
	await applyMigration(counterWins, { credsStore: new MemoryCredsStore(), signalStore: storeA })
	assert.equal(await storeA.loadPreKeyHighWater(), 541, 'counter floor 541 beats the highest stored id 500')

	const storedWins = await convertWithCreds(
		t,
		(creds) => {
			creds.nextPreKeyId = 100
		},
		{ 'pre-key-500.json': preKeyFile }
	)
	const storeB = new InMemorySignalStore()
	await applyMigration(storedWins, { credsStore: new MemoryCredsStore(), signalStore: storeB })
	assert.equal(await storeB.loadPreKeyHighWater(), 500, 'the highest stored id 500 beats counter floor 99')
})

// ---- HB-967: a first-touch seed heals a creds/store identity divergence -----

test('HB-967: seedIdentity on a fresh provider replaces a divergent stored identity left by a crashed pairing', async () => {
	const seedA = await freshSeed(1111)
	const seedB = await freshSeed(2222)
	const store = new InMemorySignalStore()
	const first = new EngineSignalProvider(store)
	await first.seedIdentity(seedB)
	await first.generateSignedPreKey(1)

	// The load path: a fresh provider over the same store is seeded
	// from the creds (identity A). Pre-fix the seed was a no-op over
	// the filled slot, the provider kept serving B, and its bundles
	// were signed by B while the handshake advertised A.
	const loaded = new EngineSignalProvider(store)
	await loaded.seedIdentity(seedA)
	const held = await loaded.identityKeyPair()
	assert.deepEqual(Buffer.from(held.publicKey), Buffer.from(seedA.identity.publicKey), 'the provider now holds the creds identity')
	assert.equal(await loaded.registrationId(), 1111)
	const bundle = await loaded.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.ok(bundle.signedPreKey.signature.byteLength > 0, 'a bundle is publishable under the healed identity')
})

test('HB-967: a seed over an identity the provider itself established stays a no-op (HB-799 discipline)', async () => {
	const seedA = await freshSeed(1111)
	const own = new EngineSignalProvider(new InMemorySignalStore())
	const ownPair = await own.identityKeyPair()
	await own.seedIdentity(seedA)
	const held = await own.identityKeyPair()
	assert.deepEqual(Buffer.from(held.publicKey), Buffer.from(ownPair.publicKey), 'the in-process identity is not replaced by a later seed')
})

// ---- HB-975: applyMigration validates the result shape before writing -------

test('HB-975: a hand-built result with malformed creds is rejected before any write', async () => {
	const base = await convertLegacyAuthState(FIXTURE_DIR)
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await assert.rejects(
		() => applyMigration({ ...base, creds: {} }, { credsStore, signalStore }),
		(err) => hasCode('migration/bad-result')(err) && !(err instanceof TypeError)
	)
	assert.equal(await credsStore.load(), undefined, 'no creds were written')
	assert.equal(await signalStore.loadIdentity(), undefined, 'no identity was written')
})

test('HB-975: a hand-built result with a non-array collection is rejected before any write', async () => {
	const base = await convertLegacyAuthState(FIXTURE_DIR)
	for (const broken of [{ preKeys: undefined }, { sessions: 'not-an-array' }, { senderKeys: 42 }]) {
		const credsStore = new MemoryCredsStore()
		const signalStore = new InMemorySignalStore()
		await assert.rejects(
			() => applyMigration({ ...base, ...broken }, { credsStore, signalStore }),
			(err) => hasCode('migration/bad-result')(err) && !(err instanceof TypeError)
		)
		assert.equal(await credsStore.load(), undefined, 'no creds were written')
		assert.equal(await signalStore.loadIdentity(), undefined, 'no identity was written')
	}
})

test('HB-975: a hand-built signed pre-key without a key pair is rejected before any write', async () => {
	const base = await convertLegacyAuthState(FIXTURE_DIR)
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await assert.rejects(
		() => applyMigration({ ...base, signedPreKey: { keyId: 1 } }, { credsStore, signalStore }),
		(err) => hasCode('migration/bad-result')(err) && !(err instanceof TypeError)
	)
	assert.equal(await credsStore.load(), undefined, 'no creds were written')
	assert.equal(await signalStore.loadIdentity(), undefined, 'no identity was written')
})

test('HB-975: a well-formed converter result still applies cleanly (control)', async () => {
	const base = await convertLegacyAuthState(FIXTURE_DIR)
	// HB-625 add. 12: the golden fixture's sender-key signing pair
	// is synthetic (unrelated fills) and the save boundary now
	// refuses it, so swap in a genuine pair — the control is a
	// well-formed, consistent result applying cleanly.
	const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	for (const entry of base.senderKeys) {
		entry.state.signingPublicKey = signing.publicKey
		entry.state.signingPrivateKey = signing.privateKey
	}
	// Migration pre-validation proves pair consistency; swap
	// the fixture's synthetic pairs for genuine ones in the
	// converter's raw 32-byte form.
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const noise = await donor.identityKeyPair()
	base.creds.noiseKey = { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey }
	const genuinePreKeys = await donor.generatePreKeys(1, base.preKeys.length)
	base.preKeys.forEach((entry, index) => {
		entry.keyPair = { publicKey: genuinePreKeys[index].keyPair.publicKey.slice(1), privateKey: genuinePreKeys[index].keyPair.privateKey }
	})
	const seeded = new InMemorySignalStore()
	const identityPublic = new Uint8Array(33)
	identityPublic[0] = 0x05
	identityPublic.set(base.creds.identityKey.publicKey, 1)
	await seeded.saveIdentity({ publicKey: identityPublic, privateKey: base.creds.identityKey.privateKey })
	const genuineSigned = await new EngineSignalProvider(seeded).generateSignedPreKey(base.signedPreKey.keyId)
	base.signedPreKey = {
		keyId: genuineSigned.keyId,
		keyPair: { publicKey: genuineSigned.keyPair.publicKey.slice(1), privateKey: genuineSigned.keyPair.privateKey },
		signature: genuineSigned.signature
	}
	for (const entry of base.sessions) {
		entry.serialized = SESSION_TEXT
	}
	const signalStore = new InMemorySignalStore()
	const summary = await applyMigration(base, { credsStore: new MemoryCredsStore(), signalStore })
	assert.ok(await signalStore.loadIdentity(), 'the identity landed')
	assert.equal(summary.preKeys, base.preKeys.length)
})

// ---- HB-976: bootstrap verifies the stored signed pre-key -------------------

test('HB-976: bootstrap heals a stored signed pre-key signed by a different identity', async () => {
	const donorA = new EngineSignalProvider(new InMemorySignalStore())
	await donorA.identityKeyPair()
	const foreign = await donorA.generateSignedPreKey(1)
	const donorB = new EngineSignalProvider(new InMemorySignalStore())
	const identityB = await donorB.identityKeyPair()

	const store = new InMemorySignalStore()
	await store.saveIdentity(identityB)
	await store.saveRegistrationId(4242)
	// HB-625 addendum 19: the save boundary refuses a signed
	// pre-key whose signature does not verify against the
	// stored identity, so the foreign record lands at load.
	const foreignRecord = {
		keyId: foreign.keyId,
		keyPair: { publicKey: foreign.keyPair.publicKey, privateKey: foreign.keyPair.privateKey },
		signature: foreign.signature
	}
	const wrapped = Object.create(store)
	wrapped.loadSignedPreKey = async (keyId) => {
		const stored = await store.loadSignedPreKey(keyId)
		if (stored !== undefined) return stored
		return keyId === undefined || keyId === foreignRecord.keyId ? foreignRecord : undefined
	}

	// Pre-fix bootstrap only checked the record existed, so the
	// provider booted silently and every bundle failed with
	// signal/corrupt-signed-pre-key (and the rotate recovery was
	// blocked by the same assertion).
	const provider = new EngineSignalProvider(wrapped)
	await provider.identityKeyPair()
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, foreign.keyId + 1, 'a fresh signed pre-key was minted under the stored identity at the next id')
	assert.equal(await provider.registrationId(), 4242)
})
