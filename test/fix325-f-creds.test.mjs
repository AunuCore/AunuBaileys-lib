// fix325-f-creds.test.mjs — Batch 3.0.25 regression tests
// (group F, store/auth/migration):
// - HB-974 add. 47: a far-future lastAccountSyncTimestamp
//   (2100) was permanent — no real mark could ever replace
//   it. The boundary heals it by dropping the mark.
// - HB-924 add. 4: sameAppStateSyncKeys re-read a.length
//   in its loop condition — a length flip forged snapshot
//   equality.
// - HB-732 add. 5: MemoryCredsStore.clear() left the
//   pairing window behind for the next identity.
// - HB-1035 add. 31: app-state creds at the per-collection
//   caps encoded past the adapter's 8 MiB value cap — the
//   two stores diverged. An aggregate budget binds now.
// - HB-729 add. 19: unknown credential keys (mee,
//   advSecretKy, me.nme, pair foreign keys) were silently
//   dropped at the normalization boundary and in
//   MemoryCredsStore.save.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryCredsStore, normalizeCredentials, sameCredentialsSnapshot, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'

const hasCode = (code) => (err) => err && err.code === code

const pair = () => {
	const generated = generateX25519KeyPair()
	return { public: generated.publicKey, private: generated.privateKey }
}

const validRaw = (extra = {}) => ({
	identityKey: pair(),
	noiseKey: pair(),
	registrationId: 4242,
	me: { id: '628111@s.whatsapp.net' },
	...extra
})

const syncKey = (index) => ({
	keyId: Buffer.from([index]).toString('base64'),
	keyData: Buffer.from(Array.from({ length: 32 }, (_, i) => (index * 37 + i * 13 + 7) & 0xff)).toString('base64')
})

test('HB-974 add.47: a far-future sync mark heals at the boundary; a real mark persists', async () => {
	const farFuture = normalizeCredentials(validRaw({ lastAccountSyncTimestamp: 4_102_444_800 }))
	assert.equal(farFuture.lastAccountSyncTimestamp, undefined, 'the 2100 mark is dropped, not vouched forever')

	const nowSeconds = Math.floor(Date.now() / 1000)
	const real = normalizeCredentials(validRaw({ lastAccountSyncTimestamp: nowSeconds - 60 }))
	assert.equal(real.lastAccountSyncTimestamp, nowSeconds - 60, 'a real mark is kept')

	const snapped = snapshotCredentials({ ...real, lastAccountSyncTimestamp: 4_102_444_800 })
	assert.equal(snapped.lastAccountSyncTimestamp, undefined, 'the snapshot boundary heals the same way')

	const store = new MemoryCredsStore()
	await store.save({ ...real, lastAccountSyncTimestamp: 4_102_444_800 })
	const loaded = await store.load()
	assert.equal(loaded.lastAccountSyncTimestamp, undefined, 'a stored far-future mark never round-trips')
	await store.save({ ...real, lastAccountSyncTimestamp: nowSeconds - 30 })
	assert.equal((await store.load()).lastAccountSyncTimestamp, nowSeconds - 30, 'a real mark persists after the heal')
})

test('HB-924 add.4: a length flip cannot forge app-state snapshot equality', () => {
	const base = normalizeCredentials(validRaw({ appStateSyncKeys: [syncKey(1), syncKey(2)] }))
	const other = normalizeCredentials(validRaw({ appStateSyncKeys: [syncKey(1), syncKey(3)] }))
	assert.equal(sameCredentialsSnapshot(base, other), false, 'honest differing snapshots compare unequal')
	assert.equal(sameCredentialsSnapshot(base, snapshotCredentials(base)), true, 'identical snapshots compare equal')

	// A length getter answering 2 to the guard and 1 to
	// the loop used to skip the second key's comparison.
	let lengthReads = 0
	const flipping = new Proxy([syncKey(1), syncKey(9)], {
		get(target, property, receiver) {
			if (property === 'length') {
				lengthReads += 1
				return lengthReads === 1 ? 2 : 1
			}

			return Reflect.get(target, property, receiver)
		}
	})
	const forged = { ...base, appStateSyncKeys: flipping }
	assert.equal(sameCredentialsSnapshot(forged, base), false, 'the flipped length cannot hide the differing second key')
})

test('HB-732 add.5: MemoryCredsStore.clear() clears the pairing window with the creds', async () => {
	const store = new MemoryCredsStore()
	await store.save(normalizeCredentials(validRaw()))
	await store.savePairingWindow({ attempts: 5, windowStartedAt: Date.now() - 1000 })
	assert.equal((await store.loadPairingWindow()).attempts, 5)
	await store.clear()
	assert.equal(await store.load(), undefined)
	assert.equal(await store.loadPairingWindow(), undefined, 'the next identity inherits no spent budget')
})

test('HB-1035 add.31: the aggregate app-state budget keeps the encoding inside the adapter value cap', () => {
	const mac = (seed) => Buffer.alloc(32, seed).toString('base64')
	const collection = (entries, seed) => ({
		version: 1,
		hash: Buffer.alloc(128, seed).toString('base64'),
		indexValueMap: Object.fromEntries(
			Array.from({ length: entries }, (_, index) => {
				const keyBytes = Buffer.alloc(32)
				keyBytes.writeUInt32BE(index + seed * 100_000, 28)
				return [keyBytes.toString('base64'), mac(seed)]
			})
		)
	})
	// Six full collections (6 × 16.384) encoded past the
	// 8 MiB adapter cap pre-fix; the memory store accepted
	// what every production backend refused.
	const sixFull = Object.fromEntries(
		Array.from({ length: 6 }, (_, index) => [`collection_${index}`, collection(16_384, index + 1)])
	)
	assert.throws(() => normalizeCredentials(validRaw({ appStateCollections: sixFull })), hasCode('session/bad-credentials'))

	// Three full collections (49.152 entries) stay inside
	// the aggregate budget and encode under the cap.
	const threeFull = Object.fromEntries(
		Array.from({ length: 3 }, (_, index) => [`collection_${index}`, collection(16_384, index + 1)])
	)
	const creds = normalizeCredentials(validRaw({ appStateCollections: threeFull }))
	const encodedLength = JSON.stringify(creds.appStateCollections).length
	assert.ok(encodedLength < 8 * 1024 * 1024, `three full collections encode to ${encodedLength} chars, inside the cap`)
})

test('HB-729 add.19: unknown credential keys refuse at the boundary and in MemoryCredsStore.save', async () => {
	assert.throws(() => normalizeCredentials(validRaw({ mee: { id: '628111@s.whatsapp.net' } })), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials(validRaw({ advSecretKy: Buffer.alloc(32) })), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials(validRaw({ me: { id: '628111@s.whatsapp.net', nme: 'Aunu' } })), hasCode('session/bad-credentials'))
	const badPair = validRaw()
	badPair.identityKey = { ...badPair.identityKey, foreign: true }
	assert.throws(() => normalizeCredentials(badPair), hasCode('session/bad-credentials'))

	const store = new MemoryCredsStore()
	const creds = normalizeCredentials(validRaw())
	await assert.rejects(store.save({ ...creds, lastPropHas: 'abc' }), hasCode('session/bad-credentials'))
	await assert.rejects(store.save({ ...creds, identityKey: { ...creds.identityKey, foreign: 1 } }), hasCode('session/bad-credentials'))
	await store.save(creds)
	assert.ok(await store.load(), 'honest creds still save and load')
})
