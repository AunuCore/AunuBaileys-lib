// fix310-1734-tombstone-hydration-load-retry-seam.test.mjs —
// HB-627 addendum 36 (batch 3.1.0 item 65): tombstone
// hydration swallowed a slot load failure (catch -> in-memory
// map) with no retry and no seam, unlike the sibling
// snapshotSession discipline. One load flake flipped a
// pruned message's verdict from corrupt-skipped-key to
// replayed-message — an ack with no resend signal. The load
// now retries once and seams a still-failing load.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = (s) => new TextEncoder().encode(s)
const dec = (b) => new TextDecoder().decode(b)
const A_ID = '628111'
const B_ID = '628222'

const settle = async (promise) => {
	try {
		return { ok: true, value: await promise }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : 'NONE' }
	}
}

const bundleFor = async (provider) => {
	const own = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: { keyId: own.signedPreKey.keyId, publicKey: own.signedPreKey.keyPair.publicKey, signature: own.signedPreKey.signature },
		oneTimePreKey: { keyId: own.preKeys[0].keyId, publicKey: own.preKeys[0].keyPair.publicKey }
	}
}

// Decrypting only m250 fills slots 0..249 and the prune keeps
// the newest 200, evicting 0..49 into a durable tombstone.
const buildPrunedPair = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA, { operationTimeoutMs: 60000 })
	const b = new EngineSignalProvider(storeB, { operationTimeoutMs: 60000 })
	await b.processPeerBundle(A_ID, await bundleFor(a))
	const messages = []
	for (let i = 0; i <= 250; i += 1) {
		messages.push(await b.encryptForPeer(A_ID, enc(`m${i}`)))
	}
	const d250 = await a.decryptFromPeer(B_ID, messages[250].kind, messages[250].body)
	assert.equal(dec(d250), 'm250')
	return { storeA, messages }
}

const flakyProvider = (storeA, failures) => {
	let failuresLeft = failures
	let seamCount = 0
	const flakyStore = new Proxy(storeA, {
		get(target, prop, receiver) {
			if (prop === 'loadSessionPruneTombstones') {
				return async (...args) => {
					if (failuresLeft > 0) {
						failuresLeft -= 1
						throw new Error('transient tombstone slot failure')
					}
					return target.loadSessionPruneTombstones(...args)
				}
			}
			const value = Reflect.get(target, prop, receiver)
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const provider = new EngineSignalProvider(flakyStore, {
		operationTimeoutMs: 60000,
		onStoreFailure: () => {
			seamCount += 1
		}
	})
	return { provider, seam: () => seamCount }
}

test('control: a pruned message classifies corrupt-skipped-key after restart', async () => {
	const { storeA, messages } = await buildPrunedPair()
	const provider = new EngineSignalProvider(storeA, { operationTimeoutMs: 60000 })
	const verdict = await settle(provider.decryptFromPeer(B_ID, messages[10].kind, messages[10].body))
	assert.equal(verdict.code, 'signal/corrupt-skipped-key')
})

test('one hydration load flake retries and the verdict stands', async () => {
	const { storeA, messages } = await buildPrunedPair()
	const { provider, seam } = flakyProvider(storeA, 1)
	const verdict = await settle(provider.decryptFromPeer(B_ID, messages[10].kind, messages[10].body))
	assert.equal(verdict.code, 'signal/corrupt-skipped-key', 'the retried load hydrates the tombstone')
	assert.equal(seam(), 0, 'a recovered load needs no seam')
})

test('a still-failing hydration load seams and the next call retries hydration', async () => {
	const { storeA, messages } = await buildPrunedPair()
	const { provider, seam } = flakyProvider(storeA, 2)
	const first = await settle(provider.decryptFromPeer(B_ID, messages[10].kind, messages[10].body))
	assert.equal(first.code, 'signal/replayed-message', 'the degraded verdict is the pre-fix one')
	assert.ok(seam() >= 1, 'the failed hydration is surfaced on the host seam')
	const second = await settle(provider.decryptFromPeer(B_ID, messages[10].kind, messages[10].body))
	assert.equal(second.code, 'signal/corrupt-skipped-key', 'the address stayed un-hydrated, so the next call loads the tombstone')
})
