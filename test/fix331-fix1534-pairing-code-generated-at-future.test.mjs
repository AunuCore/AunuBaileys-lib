// fix1534 — HB-974 addendum 79: a far-future
// pairingCodeGeneratedAt (year-2100 ceiling) passed
// the epoch domain, round-tripped the stores, and
// validated no ref — its age is negative for every
// real clock, stranding the provisional set. The
// stamp now takes the far-future bound at both creds
// boundaries.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/index.js'

const pair = () => {
	const kp = generateX25519KeyPair()
	return { public: kp.publicKey.toString('base64'), private: kp.privateKey.toString('base64') }
}
const base = () => ({ identityKey: pair(), noiseKey: pair(), registrationId: 42 })
const REF = Buffer.from('ref-test-01', 'utf8')
const fullSet = (generatedAt) => ({
	...base(),
	pairingCode: 'ABCD1234',
	pairingEphemeralKeyPair: pair(),
	pairingCodeRef: REF,
	pairingCodeGeneratedAt: generatedAt
})

test('far-future generation stamp refuses at normalize', () => {
	assert.throws(
		() => normalizeCredentials(fullSet(4102444800000)),
		(err) => err?.code === 'session/bad-credentials'
	)
})

test('far-future generation stamp refuses at snapshot', () => {
	const creds = normalizeCredentials(fullSet(Date.now()))
	assert.throws(
		() => snapshotCredentials({ ...creds, pairingCodeGeneratedAt: 4102444800000 }),
		(err) => err?.code === 'session/bad-credentials'
	)
})

test('present stamp round-trips the store', async () => {
	const creds = normalizeCredentials(fullSet(Date.now()))
	const store = new MemoryCredsStore()
	await store.save(creds)
	const loaded = await store.load()
	assert.equal(loaded?.pairingCodeGeneratedAt, creds.pairingCodeGeneratedAt)
})
