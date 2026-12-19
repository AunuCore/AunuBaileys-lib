// fix332-fix1659 — batch 3.0.32 item 91 (HB-636 addendum
// 59, run-3080): storedSessionRecordInLoadDomain decoded
// key material only from its base64 spelling, while the
// deserializer accepts a plain number array for the same
// bytes. A record spelling its rootKey (or chain material)
// as an array loaded and decrypted genuine messages, but
// the pre-check read it as outside the load domain, so a
// MAC-corrupt ciphertext on its known chain degraded to
// decrypt-failed (an escalation strike) instead of
// invalid-ciphertext. The predicate now decodes the array
// spelling under the same exact-length domain; lookup keys
// stay canonical strings. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const A_ID = '628111'
const B_ID = '628222'

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const codeOf = async (fn) => {
	try {
		const r = await fn()
		return `OK:${dec.decode(r)}`
	} catch (err) {
		return err?.code ?? 'THROW'
	}
}

const setup = async () => {
	const bStore = new InMemorySignalStore()
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	const m1 = await a.encryptForPeer(B_ID, enc.encode('satu'))
	assert.equal(await codeOf(() => b.decryptFromPeer(A_ID, m1.kind, m1.body)), 'OK:satu')
	const reply = await b.encryptForPeer(A_ID, enc.encode('balas'))
	assert.equal(await codeOf(() => a.decryptFromPeer(B_ID, reply.kind, reply.body)), 'OK:balas')
	const m2 = await a.encryptForPeer(B_ID, enc.encode('dua'))
	const corrupt = new Uint8Array(m2.body)
	corrupt[corrupt.length - 12] ^= 0xff
	return { a, b, bStore, m2, corrupt }
}

const spellAsArray = async (bStore, mutate) => {
	const address = parsePeerId(A_ID).address
	const parsed = JSON.parse(await bStore.loadSession(address))
	let mutated = 0
	const walk = (v) => {
		if (v && typeof v === 'object') {
			mutated += mutate(v)
			for (const k of Object.keys(v)) walk(v[k])
		}
	}
	walk(parsed)
	await bStore.saveSession(address, JSON.stringify(parsed))
	return mutated
}

test('fix1659: an array-spelled rootKey keeps the invalid-ciphertext verdict', async () => {
	const { b, bStore, m2, corrupt } = await setup()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_ID, m2.kind, corrupt)), 'signal/invalid-ciphertext')
	const mutated = await spellAsArray(bStore, (v) => {
		if (v.currentRatchet && typeof v.currentRatchet.rootKey === 'string') {
			v.currentRatchet.rootKey = [...Buffer.from(v.currentRatchet.rootKey, 'base64')]
			return 1
		}
		return 0
	})
	assert.ok(mutated >= 1)
	const b2 = new EngineSignalProvider(bStore)
	assert.equal(await codeOf(() => b2.decryptFromPeer(A_ID, m2.kind, corrupt)), 'signal/invalid-ciphertext')
	assert.equal(await codeOf(() => b2.decryptFromPeer(A_ID, m2.kind, m2.body)), 'OK:dua')
})

test('fix1659: array-spelled chain material keeps the invalid-ciphertext verdict', async () => {
	const { b, bStore, m2, corrupt } = await setup()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_ID, m2.kind, corrupt)), 'signal/invalid-ciphertext')
	const mutated = await spellAsArray(bStore, (v) => {
		if (v.chainKey && typeof v.chainKey.key === 'string') {
			v.chainKey.key = [...Buffer.from(v.chainKey.key, 'base64')]
			return 1
		}
		return 0
	})
	assert.ok(mutated >= 1)
	const b2 = new EngineSignalProvider(bStore)
	assert.equal(await codeOf(() => b2.decryptFromPeer(A_ID, m2.kind, corrupt)), 'signal/invalid-ciphertext')
	assert.equal(await codeOf(() => b2.decryptFromPeer(A_ID, m2.kind, m2.body)), 'OK:dua')
})

test('fix1659 control: the pristine record answers invalid-ciphertext and decrypts', async () => {
	const { b, m2, corrupt } = await setup()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_ID, m2.kind, corrupt)), 'signal/invalid-ciphertext')
	assert.equal(await codeOf(() => b.decryptFromPeer(A_ID, m2.kind, m2.body)), 'OK:dua')
})
