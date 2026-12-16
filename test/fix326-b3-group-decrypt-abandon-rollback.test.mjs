// fix326-b3-group-decrypt-abandon-rollback.test.mjs —
// batch 3.0.26 B3 item 153 (HB-1059 addendum 7): a group
// decrypt whose sender-key save was in flight when the
// caller's wait expired landed with the chain advanced;
// the plaintext was discarded and the redelivery answered
// replayed-message. The decrypt now registers an abandon
// rollback restoring the pre-decrypt state.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildOutgoing } from '../dist/esm/services/content.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const B_ID = '628222.0'
const GROUP = '120363001@g.us'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
	loadGroupSenderKeyHolders: (g) => base.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => base.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => base.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => base.saveSessionPruneTombstones(a, t),
	...overrides
})

const groupRig = async (bobOptions = {}) => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bobBase = new InMemorySignalStore()
	let armed = false
	const bobStore = wrapStore(bobBase, {
		saveSenderKeyState: async (key, state) => {
			if (armed) await sleep(8000)
			return bobBase.saveSenderKeyState(key, state)
		}
	})
	const bob = new EngineSignalProvider(bobStore, bobOptions)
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
	return {
		alice,
		bob,
		arm: () => {
			armed = true
		},
		disarm: () => {
			armed = false
		}
	}
}

test('item 153: a group decrypt abandoned mid-save redelivers cleanly', async () => {
	const { alice, bob, arm, disarm } = await groupRig({ operationTimeoutMs: 5000 })
	const msg = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'b3 abandon group' }).protoBytes)
	arm()
	assert.equal(await codeOf(() => bob.decryptFromGroup(GROUP, B_ID, msg)), 'signal/lock-timeout')
	await sleep(9000)
	disarm()
	const plain = await bob.decryptFromGroup(GROUP, B_ID, msg)
	assert.ok(new TextDecoder().decode(plain).includes('b3 abandon group'), 'the redelivery decrypts, not replayed')
})

test('item 153 control: a fast-store group decrypt still consumes exactly once', async () => {
	const { alice, bob } = await groupRig()
	const msg = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'b3 fast group' }).protoBytes)
	const plain = await bob.decryptFromGroup(GROUP, B_ID, msg)
	assert.ok(new TextDecoder().decode(plain).includes('b3 fast group'))
	assert.equal(await codeOf(() => bob.decryptFromGroup(GROUP, B_ID, msg)), 'signal/replayed-message')
})
