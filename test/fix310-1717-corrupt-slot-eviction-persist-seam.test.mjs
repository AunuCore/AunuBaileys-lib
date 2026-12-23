// fix1717 (HB-627 addendum 33): the corrupt skipped-slot eviction
// persist swallowed its store failure bare — no retry, no seam — so
// the eviction silently never landed and every redelivery re-derived
// the same corrupt verdict. The persist now takes the retry-and-seam
// discipline of every other post-decrypt write.
import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const GROUP = '120363123456789@g.us'
const A_ID = '628111'

const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `NONE:${err?.constructor?.name ?? typeof err}`)
const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}

class FlakySenderKeyStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failSave = false
		this.saveAttempts = 0
	}

	async saveSenderKeyState(stateKey, state) {
		this.saveAttempts += 1
		if (this.failSave) throw new Error('disk down')
		return super.saveSenderKeyState(stateKey, state)
	}
}

const peerStateKeyOf = async (store) => {
	const keys = await store.senderKeyStateKeys()
	return keys.find((k) => k.startsWith(`peer:${GROUP}:`) && !k.includes('fallback') && !k.includes('previous'))
}

test('fix1717: a failing eviction persist retries and seams; the verdict stands', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const bobStore = new FlakySenderKeyStore()
	let seamCalls = 0
	const bob = new EngineSignalProvider(bobStore, {
		operationTimeoutMs: 5000,
		onStoreFailure: () => {
			seamCalls += 1
		}
	})
	const { distributionMessage } = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, A_ID, distributionMessage)
	const m1 = await alice.encryptForGroup(GROUP, enc.encode('g1'))
	const m2 = await alice.encryptForGroup(GROUP, enc.encode('g2'))
	const d2 = await settle(bob.decryptFromGroup(GROUP, A_ID, m2))
	assert.equal(d2.ok, true)
	const stateKey = await peerStateKeyOf(bobStore)
	const stored = await bobStore.loadSenderKeyState(stateKey)
	stored.skippedMessageKeys[0].messageKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
	await bobStore.saveSenderKeyState(stateKey, stored)
	bobStore.failSave = true
	bobStore.saveAttempts = 0
	seamCalls = 0
	const d1 = await settle(bob.decryptFromGroup(GROUP, A_ID, m1))
	assert.equal(d1.ok, false)
	assert.equal(d1.code, 'signal/corrupt-skipped-key', 'the verdict is unchanged')
	assert.ok(seamCalls > 0, 'the failed eviction persist must reach the host seam')
	assert.ok(bobStore.saveAttempts >= 2, 'the persist is retried once before the seam')
	// Store healed: the eviction lands and the redelivery verdict moves on.
	bobStore.failSave = false
	await settle(bob.decryptFromGroup(GROUP, A_ID, m1))
	const after = await settle(bob.decryptFromGroup(GROUP, A_ID, m1))
	assert.equal(after.ok, false)
	assert.notEqual(after.code, 'signal/corrupt-skipped-key')
})

test('fix1717 control: a healthy skipped slot with a failing save already seamed', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: 5000 })
	const bobStore = new FlakySenderKeyStore()
	let seamCalls = 0
	const bob = new EngineSignalProvider(bobStore, {
		operationTimeoutMs: 5000,
		onStoreFailure: () => {
			seamCalls += 1
		}
	})
	const { distributionMessage } = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, A_ID, distributionMessage)
	const c1 = await alice.encryptForGroup(GROUP, enc.encode('h1'))
	const c2 = await alice.encryptForGroup(GROUP, enc.encode('h2'))
	await bob.decryptFromGroup(GROUP, A_ID, c2)
	bobStore.failSave = true
	seamCalls = 0
	const d1 = await settle(bob.decryptFromGroup(GROUP, A_ID, c1))
	assert.equal(d1.ok, true, 'the plaintext is delivered')
	assert.ok(seamCalls > 0)
})
