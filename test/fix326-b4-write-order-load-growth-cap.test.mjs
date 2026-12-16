// Item 134 (HB-1046 add. 6): load-hit recency stamps grew
// the write-order map with every distinct key loaded,
// unbounded between trims. Stamps are now capped at the
// collection cap, oldest evicted — observable here: the
// first-loaded slot's stamp is evicted past the cap, so
// it ages fresh at the trim and survives while older
// stamped slots are evicted.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('item 134: stamp eviction past the collection cap changes trim victim order', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const identity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const stateFor = () => ({
		keyId: 1,
		iteration: 3,
		chainKey: new Uint8Array(32).fill(7),
		signingPublicKey: identity.publicKey,
		skippedMessageKeys: []
	})
	const keyOf = (n) => `peer:120363000000000000@g.us:628${String(n).padStart(4, '0')}.1`
	// Fill the sender-key collection to its 1.000 cap, then
	// one save establishes the baseline and trims one slot.
	for (let n = 0; n < 1000; n += 1) {
		await auth.signalStore.saveSenderKeyState(keyOf(n), stateFor())
	}

	await auth.signalStore.saveSenderKeyState(keyOf(9000), stateFor())
	// Stamp the surviving slots oldest-first: 999 first,
	// then the rest, then a foreign slot — 1.001 stamps
	// against the 1.000 stamp cap evicts slot 999's stamp.
	await auth.signalStore.loadSenderKeyState(keyOf(999))
	for (let n = 1; n < 999; n += 1) {
		await auth.signalStore.loadSenderKeyState(keyOf(n))
	}

	await auth.signalStore.loadSenderKeyState(keyOf(9000))
	await backend.set(`default:sender-key:${keyOf(9500)}`, await backend.get(`default:sender-key:${keyOf(1)}`))
	await auth.signalStore.loadSenderKeyState(keyOf(9500))
	// The next save trims two victims. Slot 999's stamp
	// was evicted past the cap (and the save's own stamp
	// evicts slot 1's), so both age fresh and survive;
	// the oldest surviving stamps (2 and 3) are trimmed.
	// Without the stamp cap, slot 999 held the oldest
	// stamp and slot 1 the next — both were the victims.
	await auth.signalStore.saveSenderKeyState(keyOf(9600), stateFor())
	assert.ok(await auth.signalStore.loadSenderKeyState(keyOf(999)), 'slot 999 survives: its stamp was evicted past the cap')
	assert.ok(await auth.signalStore.loadSenderKeyState(keyOf(1)), 'slot 1 survives: the save stamp evicted its stamp')
	assert.equal(await auth.signalStore.loadSenderKeyState(keyOf(2)), undefined, 'slot 2 was trimmed')
	assert.equal(await auth.signalStore.loadSenderKeyState(keyOf(3)), undefined, 'slot 3 was trimmed')
})
