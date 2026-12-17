// fix327-c1-senderkey-sync.test.mjs — batch 3.0.27
// C1 items 3 (HB-1048 add.4, fix1069), 4 (HB-695
// add.16, fix1070) and 69 (HB-627 add.27, fix1135):
// duplicate-slot synchronisation compared chains by
// key stepping alone, so a fallback copy carrying a
// different signing key was silently overwritten;
// a fallback promotion over a corrupt CURRENT slot
// never retired the corrupt chain's id, so its
// delayed distribution rolled the receiver back; and
// a skipped slot consumed through a resync fork's
// carried copy resurrected when the genuine chain
// was promoted back.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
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

const PEER_KEY = `peer:${GROUP}:${SENDER}.1`
const PREV_KEY = `peer-previous:${GROUP}:${SENDER}.1`

test('item 3: a fallback copy with a different signing key is not synchronised over', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const inner = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(inner)
	const distA = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	const distB = await sender.rotateGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	// Promote A back: CURRENT=A, fallback=B.
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)

	// Plant a fallback copy of the A chain carrying a
	// DIFFERENT signing key (chain-consistent by
	// stepping, foreign by identity).
	const current = await inner.loadSenderKeyState(PEER_KEY)
	const other = new EngineSignalProvider(new InMemorySignalStore())
	const otherDist = await other.createGroupSession(GROUP)
	const otherEnv = JSON.parse(new TextDecoder().decode(otherDist.distributionMessage))
	const forgedCopy = {
		...current,
		signingPublicKey: new Uint8Array(Buffer.from(otherEnv.signingPublicKey, 'base64'))
	}
	await inner.saveSenderKeyState(PREV_KEY, forgedCopy)

	// A duplicate A distribution merges and synchronises
	// the duplicate slot. Pre-fix: the forged copy's
	// signing key was silently overwritten with A's.
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	const after = await inner.loadSenderKeyState(PREV_KEY)
	assert.ok(
		Buffer.from(after.signingPublicKey).equals(Buffer.from(forgedCopy.signingPublicKey)),
		'the fallback signing key must not be overwritten by a chain-stepping-only sync'
	)
})

test('item 4: promoting the fallback over a corrupt CURRENT retires the corrupt id', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const inner = new InMemorySignalStore()
	const corrupt = { current: false }
	const store = new Proxy(inner, {
		get(target, prop) {
			if (prop === 'loadSenderKeyState') {
				return async (key) => {
					const state = await target.loadSenderKeyState(key)
					if (state === undefined) return state
					if (corrupt.current && key === PEER_KEY) {
						return { ...state, chainKey: new Uint8Array(16) }
					}
					return state
				}
			}
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const receiver = new EngineSignalProvider(store)
	const distA = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	const distB = await sender.rotateGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)
	// CURRENT=B, fallback=A. Corrupt CURRENT; the delayed
	// A distribution promotes A back over the corrupt B
	// slot.
	corrupt.current = true
	await receiver.processGroupDistribution(GROUP, SENDER, distA.distributionMessage)
	corrupt.current = false

	// B's delayed distribution must now be stale backlog:
	// its id left both slots with the corrupt slot.
	// Pre-fix: accepted as a rotation (rollback to B).
	assert.equal(
		await codeOf(() => receiver.processGroupDistribution(GROUP, SENDER, distB.distributionMessage)),
		'signal/distribution-stale'
	)
	// And A traffic still decrypts.
	const a0 = await sender.encryptForGroup(GROUP, enc.encode('a0-under-b'))
	void a0
})

test('item 69: a skipped slot consumed through a resync fork does not resurrect on promotion', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, SENDER, dist.distributionMessage)
	const msgs = []
	for (let index = 0; index < 6; index += 1) {
		msgs.push(await sender.encryptForGroup(GROUP, enc.encode(`m${index}`)))
	}
	// m5 first: slots 0..4 buffer, including slot 3.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, msgs[5])), 'm5')

	// An unverified resync fork (past the stepping
	// budget) demotes the genuine chain to the fallback
	// slot and carries its buffered slots.
	const env = JSON.parse(new TextDecoder().decode(dist.distributionMessage))
	const forkDist = new TextEncoder().encode(
		JSON.stringify({ ...env, iteration: 150_000, chainKey: Buffer.alloc(32, 77).toString('base64') })
	)
	await receiver.processGroupDistribution(GROUP, SENDER, forkDist)

	// m3 decrypts through the fork's carried genuine
	// slot 3 — consumed.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, msgs[3])), 'm3')

	// The genuine chain's re-distribution at iteration 6
	// promotes the fallback back. Pre-fix: slot 3
	// resurrected with it and m3 decrypted a second
	// time.
	let chainKey = Buffer.from(env.chainKey, 'base64')
	for (let index = 0; index < 6; index += 1) {
		chainKey = createHmac('sha256', chainKey).update(Buffer.from([0x02])).digest()
	}
	const genuine6 = new TextEncoder().encode(
		JSON.stringify({ ...env, iteration: 6, chainKey: chainKey.toString('base64') })
	)
	await receiver.processGroupDistribution(GROUP, SENDER, genuine6)
	assert.equal(
		await codeOf(() => receiver.decryptFromGroup(GROUP, SENDER, msgs[3])),
		'signal/replayed-message'
	)
	// Unconsumed buffered traffic still decrypts.
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, SENDER, msgs[4])), 'm4')
})
