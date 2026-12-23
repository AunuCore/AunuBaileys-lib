// fix1722 (HB-660 addendum 16): the pending-identity cap eviction
// removed the oldest staged pin blindly, including an owed pin —
// silently un-pinning a peer whose session already speaks for that
// identity, so a reinstall was trusted without the reset HB-570
// requires. The eviction now skips owed pins; a forced owed eviction
// (every staged pin owed) seams.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const fakeKey = (seed) => {
	const key = new Uint8Array(33)
	key[0] = 5
	for (let i = 1; i < 33; i += 1) key[i] = (seed * 31 + i * 7) & 0xff
	return key
}

const runCase = async (fillToCap) => {
	const seamErrors = []
	const provider = new EngineSignalProvider(new InMemorySignalStore(), {
		operationTimeoutMs: 30000,
		onStoreFailure: (err) => {
			seamErrors.push(err)
		}
	})
	const storage = provider.storage
	await storage.isTrustedIdentity('628001', fakeKey(1))
	storage.markPendingPeerIdentityOwed('628001.0')
	const owedBefore = storage.hasOwedPeerIdentity('628001.0')
	if (fillToCap) {
		for (let i = 2; i <= 10000; i += 1) {
			await storage.isTrustedIdentity(`628${String(i).padStart(3, '0')}`, fakeKey(i))
		}

		await storage.isTrustedIdentity('629999', fakeKey(99999))
	}

	const owedAfter = storage.hasOwedPeerIdentity('628001.0')
	const reinstallTrusted = await storage.isTrustedIdentity('628001', fakeKey(424242))
	return { owedBefore, owedAfter, reinstallTrusted, seamErrors }
}

test('fix1722 control: without cap pressure the owed pin stands and reinstall is refused', async () => {
	const control = await runCase(false)
	assert.equal(control.owedBefore, true)
	assert.equal(control.owedAfter, true)
	assert.equal(control.reinstallTrusted, false)
	assert.equal(control.seamErrors.length, 0)
})

test('fix1722: cap eviction skips the owed pin instead of silently un-pinning the peer', async () => {
	const treatment = await runCase(true)
	assert.equal(treatment.owedBefore, true)
	assert.equal(treatment.owedAfter, true, 'the owed pin survives the cap eviction')
	assert.equal(treatment.reinstallTrusted, false, 'a different identity is still refused while the owed pin stands')
	assert.equal(treatment.seamErrors.length, 0, 'a non-owed eviction needs no seam')
})
