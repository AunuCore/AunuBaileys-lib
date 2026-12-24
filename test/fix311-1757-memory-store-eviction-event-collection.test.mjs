// fix311-1757 — HB-788 addendum 2: memory-store eviction
// events conflated sender-key state, retired ids, holders and
// tombstones; keys now carry the adapter's collection prefix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'

const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const senderState = () => ({
	keyId: 1,
	iteration: 0,
	chainKey: bytes(32, 0x11),
	signingPublicKey: bytes(33, 0x05),
	skippedMessageKeys: []
})

test('eviction event keys name their collection', async () => {
	const events = []
	const onEvict = (eviction) => events.push(eviction)

	const stateStore = new InMemorySignalStore({ onEvict })
	for (let i = 0; i <= 1000; i += 1) await stateStore.saveSenderKeyState(`peer:g0:628111.${i}`, senderState())

	const retiredStore = new InMemorySignalStore({ onEvict })
	for (let i = 0; i <= 1000; i += 1) await retiredStore.saveRetiredSenderKeyIds(`peer:g0:628111.${i}`, [i])

	const holdersStore = new InMemorySignalStore({ onEvict })
	// fix2074 (HB-625 addendum 24): holders keys now take the
	// canonical group-id domain, so the fixture ids are numeric.
	for (let i = 0; i <= 1000; i += 1) {
		await holdersStore.saveGroupSenderKeyHolders(`${1000 + i}@g.us`, { keyId: 1, holders: ['628111.0'] })
	}

	const tombstoneStore = new InMemorySignalStore({ onEvict })
	for (let i = 0; i <= 2000; i += 1) await tombstoneStore.saveSessionPruneTombstones(`628${100000 + i}.0`, [])

	assert.deepEqual(events, [
		{ kind: 'senderKey', key: 'sender-key:peer:g0:628111.0' },
		{ kind: 'senderKey', key: 'retired-sender-key-ids:peer:g0:628111.0' },
		{ kind: 'senderKey', key: 'group-sender-key-holders:1000@g.us' },
		{ kind: 'session', key: 'session-prune-tombstones:628100000.0' }
	])
})
