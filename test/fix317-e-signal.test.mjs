// fix317-e-signal.test.mjs — HB-1025 regression tests: the stored
// 1:1 session record accumulated one receiving chain per direction
// switch forever (the engine closes the old receiving chain but
// never deletes it, and the provider stored the record verbatim),
// growing ~105 bytes per alternating round without bound. The
// provider now prunes closed receiving chains at the store
// boundary above a written cap, keeping the current receiving
// chain, the sending chain, and — ahead of empty closed chains —
// chains still holding skipped message keys, so a delayed message
// inside the cap window still decrypts.
// Fully offline; in-memory stores only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const dec = new TextDecoder()
const enc = new TextEncoder()

// Mirrors MAX_RECEIVING_CHAINS_PER_SESSION in the provider: the
// assertions below pin the observable bound, not the constant.
const RECEIVING_CAP = 64

const pair = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	const identity = await b.identityKeyPair()
	await a.processPeerBundle('bob', {
		registrationId: await b.registrationId(),
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	return { a, b, storeA, storeB }
}

const recordStats = async (store, address) => {
	const raw = await store.loadSession(address)
	assert.equal(typeof raw, 'string')
	const parsed = JSON.parse(raw)
	let chains = 0
	let receiving = 0
	let sending = 0
	let lastRemotePresent = false
	for (const session of Object.values(parsed._sessions)) {
		const lastRemote = session.currentRatchet.lastRemoteEphemeralKey
		for (const [chainId, chain] of Object.entries(session._chains)) {
			chains++
			if (chain.chainType === 2) receiving++
			if (chain.chainType === 1) sending++
			if (chainId === lastRemote) lastRemotePresent = true
		}
	}
	return { length: raw.length, chains, receiving, sending, lastRemotePresent }
}

const alternatingRound = async (a, b, round) => {
	const m1 = await a.encryptForPeer('bob', enc.encode('a' + round))
	assert.equal(dec.decode(await b.decryptFromPeer('alice', m1.kind, m1.body)), 'a' + round)
	const m2 = await b.encryptForPeer('alice', enc.encode('b' + round))
	assert.equal(dec.decode(await a.decryptFromPeer('bob', m2.kind, m2.body)), 'b' + round)
}

test('HB-1025: alternating traffic keeps the stored receiving chains at the cap', async () => {
	const { a, b, storeA } = await pair()
	let atCap
	for (let round = 1; round <= 90; round++) {
		await alternatingRound(a, b, round)
		if (round === 70) atCap = await recordStats(storeA, 'bob.1')
	}
	const stats = await recordStats(storeA, 'bob.1')
	// Pre-fix this was receiving=90 and still growing ~105
	// bytes/round; now it plateaus at the cap.
	assert.equal(atCap.receiving, RECEIVING_CAP)
	assert.equal(stats.receiving, RECEIVING_CAP)
	assert.equal(stats.sending, 1)
	assert.equal(stats.chains, RECEIVING_CAP + 1)
	assert.equal(stats.lastRemotePresent, true)
	assert.ok(stats.length - atCap.length < 500, `record grew ${stats.length - atCap.length} bytes past the cap`)
})

test('HB-1025 control: same-direction traffic adds no receiving chains', async () => {
	const { a, b, storeA } = await pair()
	for (let round = 1; round <= 80; round++) {
		const m1 = await a.encryptForPeer('bob', enc.encode('a' + round))
		assert.equal(dec.decode(await b.decryptFromPeer('alice', m1.kind, m1.body)), 'a' + round)
	}
	const stats = await recordStats(storeA, 'bob.1')
	assert.equal(stats.chains, 1)
	assert.equal(stats.receiving, 0)
	assert.equal(stats.sending, 1)
})

test('HB-1025: a delayed message whose skipped key is inside the cap window still decrypts', async () => {
	const { a, b, storeA } = await pair()
	// Establish the session, then Bob sends two messages on one
	// chain and Alice decrypts the second first: the first
	// message's key is stored as a skipped key on that chain.
	const m1 = await a.encryptForPeer('bob', enc.encode('a1'))
	assert.equal(dec.decode(await b.decryptFromPeer('alice', m1.kind, m1.body)), 'a1')
	const delayed = await b.encryptForPeer('alice', enc.encode('delayed'))
	const second = await b.encryptForPeer('alice', enc.encode('second'))
	assert.equal(dec.decode(await a.decryptFromPeer('bob', second.kind, second.body)), 'second')
	// Far more direction switches than the cap: the delayed
	// message's chain is now the oldest receiving chain in the
	// record, surrounded by empty closed chains. It must survive
	// pruning because it still holds the skipped key.
	for (let round = 2; round <= 81; round++) {
		await alternatingRound(a, b, round)
	}
	const stats = await recordStats(storeA, 'bob.1')
	assert.equal(stats.receiving, RECEIVING_CAP)
	assert.equal(dec.decode(await a.decryptFromPeer('bob', delayed.kind, delayed.body)), 'delayed')
	// And the live session is unharmed afterwards.
	await alternatingRound(a, b, 82)
})
