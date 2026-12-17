// fix327-c2-signal-guards.test.mjs — batch 3.0.27 cluster C2 items
// 26 (HB-974 add. 67, fix1092), 27 (HB-627 add. 26, fix1093), 28
// (HB-982 add. 156, fix1094), 29 (HB-1044 add. 15, fix1095) and 30
// (HB-974 add. 68, fix1096).
//
// fix1092: an all-zero (or clamp-equivalent) private key passed the
// pair proof with its publicly derivable public key.
// fix1093: watermark/ranges coherence was never cross-checked, so
// replay-vs-evicted classification inverted on foreign state.
// fix1094: the low-order DH verdict was recomputed per chain key,
// so a cap-legal record blocked the session guard for seconds.
// fix1095: a holderAccounts baseline missing holder accounts was
// accepted, blinding departure detection for the missing accounts.
// fix1096: erased-flash 0xff fill passed every all-zero guard.
// Trials fail without the fixes; controls pin valid paths.

import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, diffieHellman, randomBytes } from 'node:crypto'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { isKeyPairConsistent, isLowOrderCurvePoint } from '../dist/esm/signal/signal-store.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const pattern = (seed) => Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + seed) % 256)
const pubKey = (u) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 0x05
	bytes[1] = u
	return bytes
}

const genuine = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const GROUP = '120363012345678901@g.us'
const STATE_KEY = `peer:${GROUP}:628222.1`

const senderState = (extra = {}) => ({
	keyId: 7,
	iteration: 100,
	chainKey: pattern(3),
	signingPublicKey: genuine.publicKey,
	skippedMessageKeys: [],
	...extra
})

// The public key X25519 derives from the all-zero private key: the
// clamp turns it into the publicly known scalar 2^254.
const zeroDerivedPublic = () => {
	const privateKey = createPrivateKey({
		key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.alloc(32)]),
		format: 'der',
		type: 'pkcs8'
	})
	const basepoint = createPublicKey({
		key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), Buffer.from([9, ...new Array(31).fill(0)])]),
		format: 'der',
		type: 'spki'
	})
	const u = diffieHellman({ privateKey, publicKey: basepoint })
	return new Uint8Array(Buffer.concat([Buffer.from([0x05]), u]))
}

test('fix1092 (HB-974 add. 67): the zero private pair is inconsistent', () => {
	const pub = zeroDerivedPublic()
	assert.equal(isKeyPairConsistent(pub, new Uint8Array(32)), false)
	const clampTwin = new Uint8Array(32)
	clampTwin[0] = 1
	assert.equal(isKeyPairConsistent(pub, clampTwin), false, 'a clamp-equivalent private is the same public scalar')
	assert.equal(isKeyPairConsistent(genuine.publicKey, genuine.privateKey), true, 'control: a genuine pair stays consistent')
})

test('fix1092 (HB-974 add. 67): stores refuse zero-private identity and sender signing material', async () => {
	const pub = zeroDerivedPublic()
	const store = new InMemorySignalStore()
	assert.equal(
		await codeOf(() => store.saveIdentity({ publicKey: pub, privateKey: new Uint8Array(32) })),
		'signal/invalid-record'
	)
	assert.equal(
		await codeOf(() =>
			store.saveSenderKeyState(STATE_KEY, senderState({ signingPublicKey: pub, signingPrivateKey: new Uint8Array(32) }))
		),
		'signal/invalid-record'
	)
	await store.saveIdentity({ publicKey: genuine.publicKey, privateKey: genuine.privateKey })
})

test('fix1093 (HB-627 add. 26): incoherent watermark/ranges sender states are refused', async () => {
	const store = new InMemorySignalStore()
	const incoherent = [
		{ skippedEvictedThrough: 50, skippedEvictedRanges: [{ from: 0, through: 10 }] },
		{ skippedEvictedThrough: 50, skippedEvictedRanges: [] },
		{ skippedEvictedThrough: 10, skippedEvictedRanges: [{ from: 0, through: 50 }] },
		{
			skippedMessageKeys: [{ iteration: 6, messageKey: pattern(5) }],
			skippedEvictedThrough: 9,
			skippedEvictedRanges: [
				{ from: 0, through: 5 },
				{ from: 8, through: 9 }
			]
		}
	]
	for (const extra of incoherent) {
		assert.equal(await codeOf(() => store.saveSenderKeyState(STATE_KEY, senderState(extra))), 'signal/invalid-record')
	}
	// Controls: production-coherent shapes stay lawful.
	await store.saveSenderKeyState(STATE_KEY, senderState({ skippedEvictedThrough: 50, skippedEvictedRanges: [{ from: 0, through: 50 }] }))
	await store.saveSenderKeyState(
		STATE_KEY,
		senderState({
			skippedMessageKeys: [{ iteration: 6, messageKey: pattern(5) }],
			skippedEvictedThrough: 5,
			skippedEvictedRanges: [
				{ from: 0, through: 5 },
				{ from: 8, through: 9 }
			]
		})
	)
	await store.saveSenderKeyState(STATE_KEY, senderState({ skippedEvictedThrough: 50 }))
})

test('fix1093 (HB-627 add. 26): incoherent tombstone ranges are refused', async () => {
	const store = new InMemorySignalStore()
	const chainId = Buffer.from(genuine.publicKey).toString('base64')
	assert.equal(
		await codeOf(() =>
			store.saveSessionPruneTombstones('628222.1', [
				{ chainId, evictedThrough: 50, wholeChain: false, evictedRanges: [{ from: 0, through: 10 }] }
			])
		),
		'signal/invalid-record'
	)
	assert.equal(
		await codeOf(() =>
			store.saveSessionPruneTombstones('628222.1', [{ chainId, evictedThrough: 5, wholeChain: false, evictedRanges: [] }])
		),
		'signal/invalid-record'
	)
	// Controls: a whole-chain tombstone's ranges sit below its final
	// counter; a partial prune's ranges reach its watermark.
	await store.saveSessionPruneTombstones('628222.1', [
		{ chainId, evictedThrough: 10, wholeChain: true, evictedRanges: [{ from: 3, through: 3 }] }
	])
	await store.saveSessionPruneTombstones('628333.1', [
		{ chainId, evictedThrough: 50, wholeChain: false, evictedRanges: [{ from: 0, through: 50 }] }
	])
})

test('fix1093 (HB-627 add. 26): the provider load guard refuses an incoherent sender state', async () => {
	class IncoherentStore extends InMemorySignalStore {
		async loadSenderKeyState() {
			return senderState({ skippedEvictedThrough: 50, skippedEvictedRanges: [{ from: 0, through: 10 }] })
		}
	}
	const provider = new EngineSignalProvider(new IncoherentStore())
	const envelope = new TextEncoder().encode(
		JSON.stringify({
			v: 1,
			keyId: 7,
			iteration: 0,
			ciphertext: Buffer.alloc(16).toString('base64'),
			signature: Buffer.alloc(64).toString('base64')
		})
	)
	await assert.rejects(provider.decryptFromGroup(GROUP, '628222.1', envelope), (err) => err.code === 'signal/corrupt-sender-key-state')
})

test('fix1094 (HB-982 add. 156): repeated low-order verdicts are memoised', () => {
	const points = Array.from({ length: 4_000 }, () => {
		const u = new Uint8Array(randomBytes(32))
		u[31] &= 0x7f
		return u
	})
	const startedFirst = performance.now()
	for (const u of points) isLowOrderCurvePoint(u)
	const firstMs = performance.now() - startedFirst
	let secondMs = Number.POSITIVE_INFINITY
	for (let run = 0; run < 3; run += 1) {
		const started = performance.now()
		for (const u of points) isLowOrderCurvePoint(u)
		secondMs = Math.min(secondMs, performance.now() - started)
	}
	assert.ok(secondMs * 5 < firstMs, `memoised pass ${secondMs.toFixed(1)}ms vs first ${firstMs.toFixed(1)}ms`)
	// Verdicts stay exact after memoisation.
	const lowOrder = new Uint8Array(32)
	lowOrder[0] = 1
	assert.equal(isLowOrderCurvePoint(lowOrder), true)
	assert.equal(isLowOrderCurvePoint(genuine.publicKey.subarray(1)), false)
})

test('fix1095 (HB-1044 add. 15): a holderAccounts baseline missing holder accounts is refused', async () => {
	const incoherent = { keyId: 1, holders: ['111.0', '222.0', '333.1'], holderAccounts: ['111'] }
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveGroupSenderKeyHolders(GROUP, incoherent)), 'signal/invalid-record')
	const { signalStore } = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	assert.equal(await codeOf(() => signalStore.saveGroupSenderKeyHolders(GROUP, incoherent)), 'auth-state/invalid-record')
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal(await codeOf(() => provider.saveGroupSenderKeyHolders(GROUP, incoherent)), 'signal/invalid-argument')
})

test('fix1095 control: a covering baseline round-trips; a stored incoherent baseline is corrupt', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const { signalStore } = makeAuthStateFromStore(backend)
	const coherent = { keyId: 1, holders: ['111.0', '222.0', '333.1'], holderAccounts: ['111', '222', '333'] }
	await signalStore.saveGroupSenderKeyHolders(GROUP, coherent)
	assert.deepEqual(await signalStore.loadGroupSenderKeyHolders(GROUP), coherent)
	const keys = await backend.list('')
	const key = keys.find((candidate) => candidate.includes('group-sender-key-holders'))
	await backend.set(key, JSON.stringify({ keyId: 1, holders: ['111.0', '222.0'], holderAccounts: ['111'] }))
	assert.equal(await codeOf(() => signalStore.loadGroupSenderKeyHolders(GROUP)), 'auth-state/corrupt-record')
})

test('fix1096 (HB-974 add. 68): erased-flash 0xff fill is refused like zero fill', async () => {
	const store = new InMemorySignalStore()
	const ff = new Uint8Array(32).fill(0xff)
	assert.equal(await codeOf(() => store.saveSenderKeyState(STATE_KEY, senderState({ chainKey: ff }))), 'signal/invalid-record')
	assert.equal(
		await codeOf(() =>
			store.saveSenderKeyState(STATE_KEY, senderState({ skippedMessageKeys: [{ iteration: 1, messageKey: ff }] }))
		),
		'signal/invalid-record'
	)
	assert.equal(
		await codeOf(() => store.saveSenderKeyState(STATE_KEY, senderState({ chainKey: new Uint8Array(32) }))),
		'signal/invalid-record',
		'zero fill stays refused'
	)
	await store.saveSenderKeyState(STATE_KEY, senderState())
})

test('fix1096 (HB-974 add. 68): a session record with a 0xff root key is refused at save', async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', new TextEncoder().encode('seed'))
	const text = await storeA.loadSession('628222.1')
	const parsed = JSON.parse(text)
	const entry = Object.values(parsed._sessions)[0]
	entry.currentRatchet.rootKey = Buffer.from(new Uint8Array(32).fill(0xff)).toString('base64')
	assert.equal(await codeOf(() => storeA.saveSession('628222.1', JSON.stringify(parsed))), 'signal/invalid-record')
	await storeA.saveSession('628222.1', text)
})
