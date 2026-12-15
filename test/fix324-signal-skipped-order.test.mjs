// fix324-signal-skipped-order.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-627 add. 11: skippedMessageKeys order was validated
//   at neither save nor load, and eviction took shift()'s
//   victim — on an unsorted list that is the NEWEST key,
//   while the watermark then claimed the older retained
//   keys were evicted too. Order is now part of the state
//   guard on both boundaries, and merge eviction sorts by
//   iteration before taking victims.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const SENDER = '628111'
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

test('HB-627 add. 11: an unsorted skipped-key list is refused at save', async () => {
	const senderStore = new InMemorySignalStore()
	const sender = new EngineSignalProvider(senderStore)
	await sender.createGroupSession(GROUP)
	const template = await senderStore.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(template)

	const store = new InMemorySignalStore()
	const unsorted = {
		keyId: template.keyId,
		chainKey: template.chainKey,
		signingPublicKey: template.signingPublicKey,
		iteration: 10,
		skippedMessageKeys: [
			{ iteration: 5, messageKey: new Uint8Array(32).fill(5) },
			{ iteration: 2, messageKey: new Uint8Array(32).fill(2) }
		]
	}
	assert.equal(await codeOf(() => store.saveSenderKeyState('peer:g:s', unsorted)), 'signal/invalid-record')
	const sorted = {
		...unsorted,
		skippedMessageKeys: [...unsorted.skippedMessageKeys].reverse()
	}
	await store.saveSenderKeyState('peer:g:s', sorted)
	assert.ok(await store.loadSenderKeyState('peer:g:s'))
})

test('HB-627 add. 11: an unsorted stored list is corrupt at load, not silently decrypted', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const inner = new InMemorySignalStore()
	const reverse = { on: false }
	const receiver = new EngineSignalProvider(
		wrapStore(inner, {
			loadSenderKeyState: async (key) => {
				const state = await inner.loadSenderKeyState(key)
				if (state === undefined || !reverse.on || !key.startsWith('peer:')) return state
				return { ...state, skippedMessageKeys: [...state.skippedMessageKeys].reverse() }
			}
		})
	)

	const dist = await sender.createGroupSession(GROUP)
	const messages = []
	for (let index = 0; index < 6; index += 1) {
		messages.push(await sender.encryptForGroup(GROUP, enc.encode(`m${index}`)))
	}
	await receiver.processGroupDistribution(GROUP, SENDER, dist.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, messages[5])), 'm5')
	// The stored chain now buffers skipped keys 0..4.
	reverse.on = true
	assert.equal(
		await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, messages[3])),
		'signal/corrupt-sender-key-state'
	)
})

test('HB-627 add. 11: merge eviction drops the oldest iterations and the watermark follows', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	const dist = await sender.createGroupSession(GROUP)
	const messages = []
	for (let index = 0; index < 210; index += 1) {
		messages.push(await sender.encryptForGroup(GROUP, enc.encode(`m${index}`)))
	}
	await receiver.processGroupDistribution(GROUP, SENDER, dist.distributionMessage)
	// Jump to 204: skipped 0..203 derived, the 200 cap keeps
	// 4..203 and the watermark covers 0..3.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, messages[204])), 'm204')
	// A re-delivery at 210 merges derived 205..209 over the
	// carried window (205 entries): eviction must take the
	// five oldest (4..8), never the newest keys.
	const redist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, redist.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, messages[209])), 'm209')
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, messages[9])), 'm9')
	assert.equal(await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, messages[8])), 'signal/no-sender-key')
	assert.equal(await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, messages[0])), 'signal/no-sender-key')
})
