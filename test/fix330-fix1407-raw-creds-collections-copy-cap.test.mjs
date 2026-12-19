// fix1407 (HB-1004 addendum 352): the raw-credentials
// snapshot in createClient copied every app-state collection
// and every index entry before normalization judged the
// caps — 3000 collections cost 3000 version reads and a
// 20,000-entry index 20,000 value reads inside construction.
// Each copy walk now stops at cap+1: one entry past the cap
// already carries the load path's refusal, so the copy
// stays bounded and the refusal still fires.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const rawWith = (appStateCollections) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		appStateCollections
	}
}

const makeClient = (initialCreds) => {
	const root = generateX25519KeyPair()
	return createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: root.publicKey,
		certRootSerial: 0,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		initialCreds
	})
}

test('fix1407: the collections copy walk stops at cap+1', async () => {
	let versionReads = 0
	const collections = {}
	for (let i = 0; i < 3000; i += 1) {
		const entry = { hash: 'h', indexValueMap: {} }
		Object.defineProperty(entry, 'version', {
			enumerable: true,
			get() {
				versionReads += 1
				return 1
			}
		})
		collections[`c${i}`] = entry
	}
	const client = makeClient(rawWith(collections))
	try {
		assert.ok(versionReads <= 17, `the walk stops at cap+1 (read ${versionReads} versions)`)
	} finally {
		await client.end()
	}
})

test('fix1407: the index-entry copy walk stops at cap+1', async () => {
	let valueReads = 0
	const indexValueMap = {}
	for (let i = 0; i < 20_000; i += 1) {
		Object.defineProperty(indexValueMap, `k${i}`, {
			enumerable: true,
			get() {
				valueReads += 1
				return 'v'
			}
		})
	}
	const client = makeClient(rawWith({ critical: { version: 1, hash: 'h', indexValueMap } }))
	try {
		assert.ok(valueReads <= 16_385, `the walk stops at cap+1 (read ${valueReads} values)`)
	} finally {
		await client.end()
	}
})

test('fix1407 control: the load path still refuses past-cap collections, and a healthy seed constructs', async () => {
	const collections = {}
	for (let i = 0; i < 17; i += 1) {
		collections[`c${i}`] = { version: 1, hash: 'h', indexValueMap: {} }
	}
	assert.throws(() => normalizeCredentials(rawWith(collections)), (err) => err.code === 'session/bad-credentials')

	const client = makeClient(rawWith({ critical: { version: 1, hash: 'h', indexValueMap: { k1: 'v' } } }))
	await client.end()
})
