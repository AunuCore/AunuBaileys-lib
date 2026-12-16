// fix325-coord5-signal.test.mjs — batch 3.0.25 COORD5 items
// 310 (HB-627 add. 19), 311 (HB-627 add. 20), 312 (HB-627
// add. 21): eviction verdicts must name only iterations
// evicted UNUSED — consumed iterations keep their replay
// verdict across merges and prunes, and a corrupt group
// skipped slot takes the heal class. Trials fail without
// the fixes; controls pin the shed/retained verdicts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const B_ID = '628222.0'
const GROUP = '120363001@g.us'
const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : `raw:${err && err.name}` }
	}
}

const includesText = (bytes, text) => {
	const needle = enc.encode(text)
	for (let i = 0; i + needle.length <= bytes.length; i++) {
		if (needle.every((v, j) => bytes[i + j] === v)) return true
	}
	return false
}

const groupRig = async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const signing = engine.curve.generateKeyPair()
	const keyId = 424242
	const chainKey0 = new Uint8Array(32).fill(9)
	const dist0 = enc.encode(
		JSON.stringify({
			v: 1,
			keyId,
			iteration: 0,
			chainKey: Buffer.from(chainKey0).toString('base64'),
			signingPublicKey: Buffer.from(signing.pubKey).toString('base64')
		})
	)
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		keyId,
		iteration: 0,
		chainKey: chainKey0,
		signingPublicKey: new Uint8Array(signing.pubKey),
		signingPrivateKey: new Uint8Array(signing.privKey),
		skippedMessageKeys: [],
		distributionMessage: dist0
	})
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	const bobStateKey = async () => {
		for (const address of ['628222.1', '628222.0', '628222']) {
			const state = await bobStore.loadSenderKeyState(`peer:${GROUP}:${address}`)
			if (state !== undefined) return `peer:${GROUP}:${address}`
		}
		return undefined
	}
	return { alice, aliceStore, bob, bobStore, bobStateKey }
}

// ---- item 310: group merge watermark vs consumed iterations ------------------------------------

test('item 310: a consumed iteration keeps its replay verdict across a >200 merge jump', async () => {
	const { alice, bob } = await groupRig()
	const msgs = []
	for (let i = 0; i < 261; i++) {
		msgs.push(await alice.encryptForGroup(GROUP, buildOutgoing({ text: `c5 m${i}` }).protoBytes))
	}

	const dist261 = (await alice.createGroupSession(GROUP)).distributionMessage
	const first = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[0]))
	assert.ok(first.ok && includesText(first.value, 'c5 m0'), 'iteration 0 consumed')
	const replayBefore = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[0]))
	assert.equal(replayBefore.code, 'signal/replayed-message', 'control: replay verdict before the merge')

	await bob.processGroupDistribution(GROUP, B_ID, dist261)
	const replayAfter = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[0]))
	assert.equal(replayAfter.code, 'signal/replayed-message', 'the merge shed range starts at the old chain position, not at 0')

	const shed = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[30]))
	assert.equal(shed.code, 'signal/no-sender-key', 'a genuinely shed iteration still draws redistribution')

	const retained = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[255]))
	assert.ok(retained.ok && includesText(retained.value, 'c5 m255'), 'a retained derived slot still decrypts')
})

test('item 310 control: a resync keeps consumed iterations replayed and carried slots live', async () => {
	const { alice, aliceStore, bob } = await groupRig()
	const early = []
	for (let i = 0; i < 4; i++) {
		early.push(await alice.encryptForGroup(GROUP, buildOutgoing({ text: `c5 r${i}` }).protoBytes))
	}

	// Consume 0 and 1 in order, then buffer slot 2 by
	// decrypting 3.
	assert.ok((await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[0]))).ok)
	assert.ok((await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[1]))).ok)
	assert.ok((await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[3]))).ok)

	// Park the sender far ahead and resync (unverified arm).
	const own = await aliceStore.loadSenderKeyState(`own:${GROUP}`)
	let chainKey = own.chainKey
	for (let i = own.iteration; i < 100_006; i++) {
		chainKey = new Uint8Array(engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02])))
	}

	await aliceStore.saveSenderKeyState(`own:${GROUP}`, { ...own, iteration: 100_006, chainKey, skippedMessageKeys: [] })
	const distFar = (await alice.createGroupSession(GROUP)).distributionMessage
	await bob.processGroupDistribution(GROUP, B_ID, distFar)

	const replay = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[0]))
	assert.equal(replay.code, 'signal/replayed-message', 'consumed iteration 0 stays a replay after the resync')
	const carried = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[2]))
	assert.ok(carried.ok && includesText(carried.value, 'c5 r2'), 'the carried slot still decrypts')
})

// ---- item 311: 1:1 prune tombstone vs consumed counters -----------------------------------------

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

test('item 311: a consumed counter keeps its replay verdict after the prune tombstone lands', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')

	const msgs = []
	for (let i = 0; i < 301; i++) {
		msgs.push(await b.encryptForPeer(A_PEER, enc.encode(`c5 p${i}`)))
	}

	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, msgs[0].kind, msgs[0].body)), 'c5 p0')
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, msgs[1].kind, msgs[1].body)), 'c5 p1')
	const replayBefore = await attempt(() => a.decryptFromPeer(B_PEER, msgs[1].kind, msgs[1].body))
	assert.equal(replayBefore.code, 'signal/replayed-message', 'control: replay verdict before the prune')

	// Counter 300 lands: slots 2..299 buffer, the save prune
	// keeps the newest 200 and tombstones the shed 2..99.
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, msgs[300].kind, msgs[300].body)), 'c5 p300')
	const replayAfter = await attempt(() => a.decryptFromPeer(B_PEER, msgs[1].kind, msgs[1].body))
	assert.equal(replayAfter.code, 'signal/replayed-message', 'counter 1 was consumed, not pruned')

	const shed = await attempt(() => a.decryptFromPeer(B_PEER, msgs[50].kind, msgs[50].body))
	assert.equal(shed.code, 'signal/corrupt-skipped-key', 'a genuinely pruned counter still draws the receipt verdict')

	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, msgs[250].kind, msgs[250].body)), 'c5 p250', 'a retained slot decrypts')
})

// ---- item 312: corrupt group skipped slot --------------------------------------------------------

test('item 312: a corrupt group skipped slot takes the heal verdict and is evicted', async () => {
	const { alice, bob, bobStore, bobStateKey } = await groupRig()
	const msgs = []
	for (let i = 0; i < 3; i++) {
		msgs.push(await alice.encryptForGroup(GROUP, buildOutgoing({ text: `c5 s${i}` }).protoBytes))
	}

	// Buffer slots 0 and 1 by decrypting 2 first.
	assert.ok((await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[2]))).ok)
	const key = await bobStateKey()
	const state = await bobStore.loadSenderKeyState(key)
	assert.deepEqual(
		state.skippedMessageKeys.map((entry) => entry.iteration),
		[0, 1]
	)

	// Corrupt slot 1's key in the store (shape-valid, wrong value).
	await bobStore.saveSenderKeyState(key, {
		...state,
		skippedMessageKeys: state.skippedMessageKeys.map((entry) =>
			entry.iteration === 1 ? { iteration: 1, messageKey: new Uint8Array(32).fill(0xee) } : entry
		)
	})

	const healthy = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[0]))
	assert.ok(healthy.ok && includesText(healthy.value, 'c5 s0'), 'control: the healthy slot decrypts')

	const corrupt = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[1]))
	assert.equal(corrupt.code, 'signal/corrupt-skipped-key', 'the corrupt slot is our state failure, not a content failure')

	const after = await bobStore.loadSenderKeyState(key)
	assert.ok(
		!after.skippedMessageKeys.some((entry) => entry.iteration === 1),
		'the corrupt slot is evicted so no later merge carries it again'
	)
	const redelivery = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[1]))
	assert.equal(redelivery.code, 'signal/no-sender-key', 'the evicted iteration now draws redistribution')
})
