// fix327-c1-prekey.test.mjs — batch 3.0.27 C1 items
// 5 (HB-966 add.4, fix1071) and 67 (HB-1004 add.332,
// fix1133): generateSignedPreKey minted over a live
// signed pre-key slot whenever the guard's load
// missed, silently replacing the published public
// key; and store failures on the pre-key paths were
// classified prekey-failed, hiding the store outage
// from retry logic that keys on store-failed.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const failingStore = (base, methods) => new Proxy(base, {
	get(target, prop) {
		if (methods.includes(prop)) {
			return async () => {
				throw new Error('store down')
			}
		}
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

test('item 5: a load-miss over a live signed pre-key slot refuses instead of re-minting', async () => {
	const base = new InMemorySignalStore()
	let miss = false
	const store = new Proxy(base, {
		get(target, prop) {
			if (prop === 'loadSignedPreKey') {
				return async (keyId) => (miss ? undefined : target.loadSignedPreKey(keyId))
			}
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const provider = new EngineSignalProvider(store)
	const first = await provider.generateSignedPreKey(7)

	miss = true
	// Pre-fix: NO-THROW, and the stored public key
	// changed under the published bundle.
	assert.equal(await codeOf(() => provider.generateSignedPreKey(7)), 'signal/corrupt-signed-pre-key')
	miss = false
	const stored = await base.loadSignedPreKey(7)
	assert.ok(stored)
	assert.ok(
		Buffer.from(stored.keyPair.publicKey).equals(Buffer.from(first.keyPair.publicKey)),
		'the live signed pre-key must survive a load-miss generate'
	)
})

test('item 5 control: a genuinely empty slot still mints', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const minted = await provider.generateSignedPreKey(9)
	assert.equal(minted.keyId, 9)
	const again = await provider.generateSignedPreKey(9)
	assert.ok(Buffer.from(again.keyPair.publicKey).equals(Buffer.from(minted.keyPair.publicKey)))
})

test('item 67: a failing pre-key save classifies as store-failed', async () => {
	const provider = new EngineSignalProvider(failingStore(new InMemorySignalStore(), ['savePreKey']))
	assert.equal(await codeOf(() => provider.generatePreKeys(1, 1)), 'signal/store-failed')
})

test('item 67: a failing signed pre-key save classifies as store-failed', async () => {
	const provider = new EngineSignalProvider(failingStore(new InMemorySignalStore(), ['saveSignedPreKey']))
	assert.equal(await codeOf(() => provider.generateSignedPreKey(3)), 'signal/store-failed')
})

test('item 67: a failing high-water save classifies as store-failed', async () => {
	const provider = new EngineSignalProvider(failingStore(new InMemorySignalStore(), ['savePreKeyHighWater']))
	assert.equal(await codeOf(() => provider.generatePreKeys(1, 1)), 'signal/store-failed')
})

test('item 67: a failing high-water load classifies as store-failed', async () => {
	const provider = new EngineSignalProvider(failingStore(new InMemorySignalStore(), ['loadPreKeyHighWater']))
	assert.equal(await codeOf(() => provider.generatePreKeys(1, 1)), 'signal/store-failed')
})

test('item 67: a failing signed pre-key load classifies as store-failed', async () => {
	const base = new InMemorySignalStore()
	let failing = false
	const store = new Proxy(base, {
		get(target, prop) {
			if (prop === 'loadSignedPreKey' && failing) {
				return async () => {
					throw new Error('store down')
				}
			}
			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const provider = new EngineSignalProvider(store)
	// Warm the identity bootstrap first: its probe treats
	// load throws as healable corrupt occupants by design
	// (HB-976 addendum 3), which is a different verdict
	// family from the generate guard's load below.
	await provider.generateSignedPreKey(1)
	failing = true
	assert.equal(await codeOf(() => provider.generateSignedPreKey(3)), 'signal/store-failed')
})

test('item 67 control: a sender-key save failure already classifies as store-failed', async () => {
	const provider = new EngineSignalProvider(failingStore(new InMemorySignalStore(), ['saveSenderKeyState']))
	assert.equal(await codeOf(() => provider.createGroupSession('123@g.us')), 'signal/store-failed')
})
