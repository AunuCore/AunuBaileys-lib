// fix328-fix1257-tombstone-hydration-salvage.test.mjs
// HB-627 add.31: one corrupt tombstone entry (or a list
// past the examined cap) dropped the whole hydrated
// list, and the heal persist overwrote the durable slot
// without the valid tombstones — a late message on a
// pruned chain read as a replay and was lost.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = async (fn) => {
	try {
		await fn()
		return 'OK'
	} catch (err) {
		return err?.code ?? 'unknown'
	}
}

const METHODS = [
	'loadIdentity', 'saveIdentity', 'loadRegistrationId', 'saveRegistrationId',
	'loadPreKey', 'savePreKey', 'removePreKey', 'preKeyIds',
	'loadSignedPreKey', 'saveSignedPreKey', 'signedPreKeyIds',
	'sessionAddresses', 'peerIdentityIds', 'loadPreKeyHighWater', 'savePreKeyHighWater',
	'loadSession', 'saveSession', 'removeSession',
	'loadPeerIdentity', 'savePeerIdentity', 'removePeerIdentity',
	'loadSenderKeyState', 'saveSenderKeyState', 'senderKeyStateKeys',
	'loadRetiredSenderKeyIds', 'saveRetiredSenderKeyIds',
	'loadGroupSenderKeyHolders', 'saveGroupSenderKeyHolders',
	'loadSessionPruneTombstones', 'saveSessionPruneTombstones'
]
const wrapStore = (base, overrides = {}) => {
	const wrapper = {}
	for (const method of METHODS) {
		wrapper[method] = (...args) => base[method](...args)
	}
	return Object.assign(wrapper, overrides)
}

const setupPair = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	const bIdentity = await b.identityKeyPair()
	await a.processPeerBundle('628222.1', {
		registrationId: await b.registrationId(),
		identityKey: bIdentity.publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const msgs = []
	for (let i = 0; i <= 300; i += 1) {
		msgs.push(await a.encryptForPeer('628222.1', new TextEncoder().encode(`m${i}`)))
	}
	await b.decryptFromPeer('628111.1', msgs[0].kind, msgs[0].body)
	await b.decryptFromPeer('628111.1', msgs[300].kind, msgs[300].body)
	return { b, storeB, msgs }
}

test('fix1257 control: a clean tombstone list classifies the pruned message as corrupt-skipped-key', async () => {
	const { b, msgs } = await setupPair()
	assert.equal(await codeOf(() => b.decryptFromPeer('628111.1', msgs[50].kind, msgs[50].body)), 'signal/corrupt-skipped-key')
})

test('fix1257: one invalid entry no longer drops the valid tombstones', async () => {
	const { storeB, msgs } = await setupPair()
	const valid = await storeB.loadSessionPruneTombstones('628111.1')
	assert.ok(valid.length >= 1)
	const store = wrapStore(storeB, {
		loadSessionPruneTombstones: async () => [...valid, { chainId: 42, evictedThrough: 1, wholeChain: false }]
	})
	const b2 = new EngineSignalProvider(store)
	assert.equal(await codeOf(() => b2.decryptFromPeer('628111.1', msgs[50].kind, msgs[50].body)), 'signal/corrupt-skipped-key')
	await sleep(50)
	const after = await storeB.loadSessionPruneTombstones('628111.1')
	assert.ok(after.length >= 1, 'the heal persist kept the valid tombstones')
})

test('fix1257: a list past the examined cap still salvages the valid head', async () => {
	const { storeB, msgs } = await setupPair()
	const valid = await storeB.loadSessionPruneTombstones('628111.1')
	const junk = Array.from({ length: 5000 }, () => ({ chainId: 42, evictedThrough: 1, wholeChain: false }))
	const store = wrapStore(storeB, {
		loadSessionPruneTombstones: async () => [...valid, ...junk]
	})
	const b2 = new EngineSignalProvider(store)
	assert.equal(await codeOf(() => b2.decryptFromPeer('628111.1', msgs[50].kind, msgs[50].body)), 'signal/corrupt-skipped-key')
})
