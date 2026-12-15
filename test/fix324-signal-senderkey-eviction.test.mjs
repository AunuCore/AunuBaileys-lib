// fix324-signal-senderkey-eviction.test.mjs — Batch 3.0.24
// regression tests (group E, signal):
// - HB-695 add. 10: capacity eviction in the in-memory
//   signal store treated every sender-key slot alike, so
//   the CURRENT chain of a quiet group was evicted while
//   its retained fallback (previous) slot survived — the
//   live chain was gone with no distribution able to name
//   the loss. CURRENT slots (own:/peer:) are now protected:
//   previous slots evict first, and a load hit refreshes a
//   slot's recency like the peer-identity and holder slots.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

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

// A genuine own sender-key state to use as save template:
// the store's consistency guard accepts it verbatim.
const templateState = async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.createGroupSession('120363999@g.us')
	const state = await store.loadSenderKeyState('own:120363999@g.us')
	assert.ok(state)
	return state
}

test('HB-695 add. 10: previous slots evict before the CURRENT slot at the cap', async () => {
	const template = await templateState()
	const store = new InMemorySignalStore()
	await store.saveSenderKeyState('peer:120363001@g.us:628111', template)
	await store.saveSenderKeyState('peer-previous:120363001@g.us:628111', template)
	// Fill past the 1_000 cap with previous slots only: the
	// one eviction must take a previous slot, never CURRENT.
	for (let index = 0; index < 999; index += 1) {
		await store.saveSenderKeyState(`peer-previous:120363${1000 + index}@g.us:628111`, template)
	}

	assert.ok(
		await store.loadSenderKeyState('peer:120363001@g.us:628111'),
		'the CURRENT slot survives previous-slot pressure'
	)
	assert.equal(
		await store.loadSenderKeyState('peer-previous:120363001@g.us:628111'),
		undefined,
		'the oldest previous slot was the victim'
	)
	assert.equal(store.evictionCounts().senderKey, 1)
})

test('HB-695 add. 10: a load hit refreshes CURRENT recency against eviction', async () => {
	const template = await templateState()
	const store = new InMemorySignalStore()
	await store.saveSenderKeyState('peer:120363001@g.us:628111', template)
	for (let index = 0; index < 999; index += 1) {
		await store.saveSenderKeyState(`peer:120363${1000 + index}@g.us:628111`, template)
	}

	// The quiet group's CURRENT slot is read (a decrypt
	// attempt) — that use must count as recency.
	assert.ok(await store.loadSenderKeyState('peer:120363001@g.us:628111'))
	await store.saveSenderKeyState('peer:1203637777@g.us:628111', template)

	assert.ok(
		await store.loadSenderKeyState('peer:120363001@g.us:628111'),
		'the recently loaded CURRENT slot survives'
	)
	assert.equal(
		await store.loadSenderKeyState('peer:1203631000@g.us:628111'),
		undefined,
		'the least recently used CURRENT slot was the victim'
	)
})

test('HB-695 add. 10 control: a distribution re-installs a chain whose CURRENT slot is gone', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)
	const GROUP = '120363001@g.us'
	const SENDER = '628111'

	const distA = await sender.createGroupSession(GROUP)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	const distB = await sender.rotateGroupSession(GROUP)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))

	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)

	// Simulate the evicted CURRENT slot with a fresh
	// receiver whose store holds nothing for this chain:
	// the sender's re-distribution of the live chain
	// re-installs it. The distribution carries iteration
	// 1, so b0's key is gone with the evicted slot — the
	// fresh-install watermark answers the receipt-drawing
	// evicted verdict for it, and new traffic decrypts.
	const healed = new EngineSignalProvider(new InMemorySignalStore())
	const redistB = await sender.createGroupSession(GROUP)
	await healed.processGroupDistribution(GROUP, SENDER, redistB.distributionMessage)
	const b1 = await sender.encryptForGroup(GROUP, enc.encode('b1'))
	assert.equal(dec.decode(await healed.decryptFromGroup(GROUP, SENDER, b1)), 'b1')
	assert.equal(await codeOf(() => healed.decryptFromGroup(GROUP, SENDER, b0)), 'signal/no-sender-key')
})
