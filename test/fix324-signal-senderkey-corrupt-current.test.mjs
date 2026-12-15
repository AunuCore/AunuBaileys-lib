// fix324-signal-senderkey-corrupt-current.test.mjs — Batch
// 3.0.24 regression tests (group E, signal):
// - HB-695 add. 9: a corrupt sender-key CURRENT slot blocked
//   every healing path at once — distribution processing,
//   own rotation/creation, and fallback decryption all threw
//   corrupt-sender-key-state before reaching the artefact
//   that could heal the slot, wedging the group permanently.
//   Healing paths now peek the corrupt slot, install the
//   incoming chain over it (retiring the peeked id), and let
//   the fallback chain decrypt while the current slot is
//   corrupt.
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

// A receiver whose CURRENT peer slot reads back corrupt (a
// truncated chain key) while `corrupt.current` is armed. The
// durable slot underneath stays healthy; only the load lies,
// which is exactly the partial-restore/bit-rot shape.
const corruptibleReceiver = () => {
	const inner = new InMemorySignalStore()
	const corrupt = { current: false, own: false }
	const store = wrapStore(inner, {
		loadSenderKeyState: async (key) => {
			const state = await inner.loadSenderKeyState(key)
			if (state === undefined) return state
			if (corrupt.current && key.startsWith('peer:')) {
				return { ...state, chainKey: new Uint8Array(16) }
			}
			if (corrupt.own && key.startsWith('own:')) {
				return { ...state, chainKey: new Uint8Array(16) }
			}
			return state
		}
	})
	return { inner, corrupt, provider: new EngineSignalProvider(store) }
}

test('HB-695 add. 9: a rotation distribution heals a corrupt CURRENT slot', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { corrupt, provider: receiver } = corruptibleReceiver()

	const distA = await sender.createGroupSession(GROUP)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')

	corrupt.current = true
	const distB = await sender.rotateGroupSession(GROUP)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))
	// Pre-fix: corrupt-sender-key-state — the healing artefact
	// itself was refused by the slot it would replace.
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	corrupt.current = false
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')
	// The corrupt chain id was retired by the heal: its delayed
	// distribution is stale backlog, not a rollback.
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)),
		'signal/distribution-stale'
	)
})

test('HB-695 add. 9: a same-chain redistribution re-installs over a corrupt CURRENT slot', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { corrupt, provider: receiver } = corruptibleReceiver()

	const distA = await sender.createGroupSession(GROUP)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	const a1 = await sender.encryptForGroup(GROUP, enc.encode('a1'))
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')

	corrupt.current = true
	const redist = await sender.createGroupSession(GROUP)
	assert.equal(redist.keyId, distA.keyId)
	await receiver.processGroupDistribution(GROUP, SENDER, redist.distributionMessage)
	corrupt.current = false
	// The re-distribution carries the chain at iteration 2,
	// so traffic from there on decrypts. a1's key lived
	// only in the corrupt slot's chain and cannot be
	// re-derived from iteration 2 — it is lost, and the
	// heal watermark says so with the receipt-drawing
	// evicted verdict instead of a replay strike. a0,
	// consumed before the corruption, takes the same
	// verdict: the healed chain cannot prove consumption.
	const a2 = await sender.encryptForGroup(GROUP, enc.encode('a2'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a2)), 'a2')
	assert.equal(await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, a1)), 'signal/no-sender-key')
	assert.equal(await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, a0)), 'signal/no-sender-key')
})

test('HB-695 add. 9: the fallback chain decrypts while the CURRENT slot is corrupt', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { corrupt, provider: receiver } = corruptibleReceiver()

	const distA = await sender.createGroupSession(GROUP)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	const a1 = await sender.encryptForGroup(GROUP, enc.encode('a1'))
	const distB = await sender.rotateGroupSession(GROUP)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))

	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)

	corrupt.current = true
	// Pre-fix: the corrupt CURRENT assert threw before the
	// fallback slot was ever consulted.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a1)), 'a1')
	// A ciphertext naming the corrupt chain itself still gets
	// the corrupt verdict — the fallback cannot speak for it.
	assert.equal(await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, b0)), 'signal/corrupt-sender-key-state')
})

test('HB-695 add. 9: own rotation and creation mint over a corrupt own slot', async () => {
	const senderSide = corruptibleReceiver()
	const sender = senderSide.provider
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	const distA = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)

	senderSide.corrupt.own = true
	// Pre-fix: corrupt-sender-key-state from both healing paths.
	const distB = await sender.rotateGroupSession(GROUP)
	senderSide.corrupt.own = false
	assert.notEqual(distB.keyId, distA.keyId)
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')

	senderSide.corrupt.own = true
	const distC = await sender.createGroupSession(GROUP)
	senderSide.corrupt.own = false
	assert.notEqual(distC.keyId, distB.keyId)
	await receiver.processGroupDistribution(GROUP, SENDER, distC.distributionMessage)
	const c0 = await sender.encryptForGroup(GROUP, enc.encode('c0'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, c0)), 'c0')
})
