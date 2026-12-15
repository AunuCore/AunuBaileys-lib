// fix324-signal-regid-heal.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-609 add. 82: the stored-registrationId heal covered
//   only undefined/0. An out-of-domain stored value
//   (20000, "5") hit the assertion on every bootstrap and
//   wedged the provider permanently, although the
//   registration id is local material that re-mints
//   exactly like 0. The heal domain is now the whole
//   complement of [1, 16383].
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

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

const storeWithStoredRegId = (stored) => {
	const inner = new InMemorySignalStore()
	const slot = { value: stored, saves: [] }
	const store = wrapStore(inner, {
		loadRegistrationId: async () => slot.value,
		saveRegistrationId: async (v) => {
			slot.saves.push(v)
			slot.value = v
		}
	})
	return { slot, store }
}

test('HB-609 add. 82: an out-of-domain stored registration id heals by re-mint', async () => {
	for (const stored of [20000, '5', -3, 1.5]) {
		const { slot, store } = storeWithStoredRegId(stored)
		const provider = new EngineSignalProvider(store)
		const healed = await provider.registrationId()
		assert.ok(
			Number.isInteger(healed) && healed >= 1 && healed <= 16383,
			`stored ${String(stored)} heals into the domain, got ${healed}`
		)
		assert.deepEqual(slot.saves, [healed], 'the healed id is persisted')

		// A fresh provider over the same store reads the
		// healed value back — no second mint, no wedge.
		const restarted = new EngineSignalProvider(store)
		assert.equal(await restarted.registrationId(), healed)
		assert.deepEqual(slot.saves, [healed])
	}
})

test('HB-609 add. 82 control: an in-domain stored registration id is kept verbatim', async () => {
	const { slot, store } = storeWithStoredRegId(4242)
	const provider = new EngineSignalProvider(store)
	assert.equal(await provider.registrationId(), 4242)
	assert.deepEqual(slot.saves, [])
})
