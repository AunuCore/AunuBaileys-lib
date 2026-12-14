// fix323-signal-group-distribution-reorder.test.mjs — Batch
// 3.0.23 regression tests (group E, signal):
// - HB-695 add. 8: a delayed distribution for a chain that was
//   never stored (the sender rotated A→B and B's distribution
//   landed first) was accepted as a rotation, retiring B;
//   B ciphertexts then failed no-sender-key and B's
//   redistribution was refused distribution-stale — a wedge.
//   The replaced chain is now retained in a fallback slot:
//   decrypt tries both chains, a distribution naming the
//   fallback chain promotes it back, and an id retires
//   permanently only after a second replacement.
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

test('HB-695 add. 8: out-of-order distributions keep both chains decryptable, no wedge', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	const distA = await sender.createGroupSession(GROUP)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	const distB = await sender.rotateGroupSession(GROUP)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))
	const b1 = await sender.encryptForGroup(GROUP, enc.encode('b1'))
	assert.notEqual(distA.keyId, distB.keyId)

	// B's distribution lands first; the delayed A distribution
	// arrives behind it (ack-loss redelivery).
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)

	// The wedge: pre-fix this was signal/no-sender-key and the
	// redistribution below was signal/distribution-stale.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b1)), 'b1')
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')

	// B's redistribution (the sender's current chain, encoded
	// at its live iteration) promotes B back to current.
	const redistB = await sender.createGroupSession(GROUP)
	assert.equal(redistB.keyId, distB.keyId)
	await receiver.processGroupDistribution(GROUP, SENDER, redistB.distributionMessage)
	const b2 = await sender.encryptForGroup(GROUP, enc.encode('b2'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b2)), 'b2')
	// A is the fallback now: its consumed message replays as a
	// replay, not a strike-class failure.
	assert.equal(await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, a0)), 'signal/replayed-message')
})

test('HB-695 add. 8 control: in-order rotation still refuses the replaced distribution as stale', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	const distA = await sender.createGroupSession(GROUP)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	const distB = await sender.rotateGroupSession(GROUP)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))

	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	// A's distribution is now a rollback against the fallback
	// chain (already advanced past it): refused stale, and the
	// live chain is untouched.
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)),
		'signal/distribution-stale'
	)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')
})

test('HB-695 add. 8: a second replacement retires the first chain for good', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	const distA = await sender.createGroupSession(GROUP)
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0'))
	const distB = await sender.rotateGroupSession(GROUP)
	const b0 = await sender.encryptForGroup(GROUP, enc.encode('b0'))
	const distC = await sender.rotateGroupSession(GROUP)
	const c0 = await sender.encryptForGroup(GROUP, enc.encode('c0'))

	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, a0)), 'a0')
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, b0)), 'b0')
	// C replaces B as current and B takes the fallback slot,
	// pushing A out: A retires permanently.
	await receiver.processGroupDistribution(GROUP, SENDER, distC.distributionMessage)
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, c0)), 'c0')
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)),
		'signal/distribution-stale',
		'a chain replaced twice stays retired'
	)
	assert.equal(
		await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, a0)),
		'signal/no-sender-key',
		'the retired chain no longer decrypts'
	)
	// B is the retained fallback: its consumed message is a
	// replay outcome, proving the chain is still held.
	assert.equal(await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, b0)), 'signal/replayed-message')
})
