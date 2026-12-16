// fix325-e2-resync-carried-watermark.test.mjs — batch 3.0.25
// group E2 regression (item 260):
// - HB-1048 addendum 1: the unverified-resync arm of
//   mergeRedeliveredDistribution wrote the skipped-key
//   eviction watermark at iteration - 1 while retaining the
//   carried skipped keys below it. The HB-627 addendum 18
//   guards (load and save) refuse a watermark at or past
//   the oldest retained skipped entry, so the resync save
//   failed signal/invalid-record and every later
//   re-distribution failed identically — the (group, sender)
//   chain wedged until a rotation. The resync watermark now
//   stops behind the oldest carried key.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const B_ID = '628222.0'
const GROUP = '120363001@g.us'
const FAR_ITERATION = 100_006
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

// The sender chain is parked directly through the store, the
// fix320-g48 pattern: encrypting 100k messages to reach the
// resync budget proves nothing extra — the distributions,
// ciphertexts and decrypts under test all run through the
// real provider paths.
const resyncRig = async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const signing = engine.curve.generateKeyPair()
	const keyId = 424242
	const chainKey0 = new Uint8Array(32).fill(9)
	const encodeDist = (iteration, chainKey) =>
		enc.encode(
			JSON.stringify({
				v: 1,
				keyId,
				iteration,
				chainKey: Buffer.from(chainKey).toString('base64'),
				signingPublicKey: Buffer.from(signing.pubKey).toString('base64')
			})
		)
	const dist0 = encodeDist(0, chainKey0)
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
	const early = []
	for (let i = 0; i < 4; i++) {
		early.push(await alice.encryptForGroup(GROUP, buildOutgoing({ text: `e2 m${i}` }).protoBytes))
	}
	// Park the sender at FAR_ITERATION and take the resync
	// distribution before encrypting the far ciphertext, so
	// the distribution lands exactly on its iteration.
	const own = await aliceStore.loadSenderKeyState(`own:${GROUP}`)
	let chainKey = own.chainKey
	for (let i = own.iteration; i < FAR_ITERATION; i++) {
		chainKey = new Uint8Array(engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02])))
	}
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		...own,
		iteration: FAR_ITERATION,
		chainKey,
		skippedMessageKeys: [],
		distributionMessage: dist0
	})
	const distFar = (await alice.createGroupSession(GROUP)).distributionMessage
	const farCt = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'e2 far' }).protoBytes)
	const bobState = async () => {
		for (const address of ['628222.1', '628222.0', '628222']) {
			const state = await bobStore.loadSenderKeyState(`peer:${GROUP}:${address}`)
			if (state !== undefined) return state
		}
		return undefined
	}
	return { alice, bob, early, distFar, farCt, bobState }
}

test('HB-1048 addendum 1 (fix325-e2-resync-carried-watermark): a resync past carried skipped keys is accepted and both the far and carried messages decrypt', async () => {
	const { bob, early, distFar, farCt, bobState } = await resyncRig()
	// Buffer skipped keys 0 and 1 by decrypting m2 first.
	const decM2 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[2]))
	assert.ok(decM2.ok && includesText(decM2.value, 'e2 m2'), 'the in-window jump decrypts and buffers the skipped keys')
	const before = await bobState()
	assert.deepEqual(
		before.skippedMessageKeys.map((entry) => entry.iteration),
		[0, 1],
		'the receiver retains skipped keys 0 and 1'
	)
	// The far ciphertext alone cannot jump the chain cap.
	const decFarEarly = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, farCt))
	assert.equal(decFarEarly.ok, false)
	assert.equal(decFarEarly.code, 'signal/no-sender-key')
	// Pre-fix this resync was refused signal/invalid-record:
	// the watermark at FAR_ITERATION - 1 sat past the
	// retained keys 0 and 1 the save guard protects.
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, distFar))
	assert.ok(heal.ok, `the resync distribution must be accepted (got ${heal.code})`)
	const after = await bobState()
	assert.equal(after.iteration, FAR_ITERATION)
	assert.deepEqual(
		after.skippedMessageKeys.map((entry) => entry.iteration),
		[0, 1],
		'the carried keys survive the resync'
	)
	assert.ok(
		after.skippedEvictedThrough === undefined || after.skippedEvictedThrough < 0,
		'the watermark stays behind the oldest carried key'
	)
	const decFar = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, farCt))
	assert.ok(decFar.ok && includesText(decFar.value, 'e2 far'), 'the far message decrypts from the resynced chain')
	const decM0 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[0]))
	assert.ok(decM0.ok && includesText(decM0.value, 'e2 m0'), 'the carried key still decrypts its late message')
	const decM1 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[1]))
	assert.ok(decM1.ok && includesText(decM1.value, 'e2 m1'), 'the second carried key still decrypts')
})

test('HB-1048 addendum 1 (fix325-e2-resync-carried-watermark): the resync watermark stops at the oldest carried iteration minus one', async () => {
	const { bob, early, distFar, farCt, bobState } = await resyncRig()
	// Consume m0, then buffer 1 and 2 by decrypting m3: the
	// oldest carried key is 1, so the watermark may name
	// iteration 0 and nothing above it.
	const decM0 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[0]))
	assert.ok(decM0.ok && includesText(decM0.value, 'e2 m0'))
	const decM3 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[3]))
	assert.ok(decM3.ok && includesText(decM3.value, 'e2 m3'))
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, distFar))
	assert.ok(heal.ok, `the resync distribution must be accepted (got ${heal.code})`)
	const after = await bobState()
	assert.deepEqual(
		after.skippedMessageKeys.map((entry) => entry.iteration),
		[1, 2],
		'the carried keys survive the resync'
	)
	assert.equal(after.skippedEvictedThrough, 0, 'the watermark advances only to the oldest carried iteration minus one')
	const decFar = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, farCt))
	assert.ok(decFar.ok && includesText(decFar.value, 'e2 far'), 'the far message decrypts from the resynced chain')
	const decM1 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[1]))
	assert.ok(decM1.ok && includesText(decM1.value, 'e2 m1'), 'the carried key still decrypts its late message')
})

test('HB-1048 addendum 1 (fix325-e2-resync-carried-watermark) (control): a resync with no carried keys still names every jumped iteration', async () => {
	const { bob, distFar, farCt, bobState } = await resyncRig()
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, distFar))
	assert.ok(heal.ok, `the resync distribution must be accepted (got ${heal.code})`)
	const after = await bobState()
	assert.equal(after.iteration, FAR_ITERATION)
	assert.equal(after.skippedEvictedThrough, FAR_ITERATION - 1, 'with nothing carried the watermark covers the whole jump')
	const decFar = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, farCt))
	assert.ok(decFar.ok && includesText(decFar.value, 'e2 far'), 'the far message decrypts from the resynced chain')
})

test('HB-1048 addendum 1 (fix325-e2-resync-carried-watermark) (control): a verified re-delivery inside the stepping budget still merges carried keys', async () => {
	const alice = new EngineSignalProvider()
	const bob = new EngineSignalProvider()
	const dist0 = (await alice.createGroupSession(GROUP)).distributionMessage
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	const early = []
	for (let i = 0; i < 3; i++) {
		early.push(await alice.encryptForGroup(GROUP, buildOutgoing({ text: `e2 c${i}` }).protoBytes))
	}
	const decM2 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[2]))
	assert.ok(decM2.ok && includesText(decM2.value, 'e2 c2'), 'the in-window jump decrypts and buffers the skipped keys')
	// The sender's distribution at iteration 3 verifies
	// against the stored chain and merges.
	const distNow = (await alice.createGroupSession(GROUP)).distributionMessage
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, distNow))
	assert.ok(heal.ok, `the verified re-delivery must be accepted (got ${heal.code})`)
	const decM0 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, early[0]))
	assert.ok(decM0.ok && includesText(decM0.value, 'e2 c0'), 'the carried key still decrypts after the verified merge')
	const nextCt = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'e2 c3' }).protoBytes)
	const decNext = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, nextCt))
	assert.ok(decNext.ok && includesText(decNext.value, 'e2 c3'), 'the merged chain keeps decrypting')
})
