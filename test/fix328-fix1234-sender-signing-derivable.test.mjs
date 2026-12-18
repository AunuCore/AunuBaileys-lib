// fix328-fix1234-sender-signing-derivable.test.mjs — batch
// 3.0.28 G1 item 68 (HB-974 addendum 75): the provider's
// sender-key load guard proved the signing pair by
// sign+verify only, so a permissive host store could hand
// it a state whose signing private key is publicly
// derivable (zero-derived or uniform-fill) and the
// provider encrypted group traffic under a key anyone can
// forge. assertSenderKeyState must refuse derivable
// signing private keys before the pair probe.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { deriveX25519PublicKey } from '../dist/esm/kernel/session/crypto.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

// A permissive host store: sender-key states live in its
// own map with NO signing-material guard on save or load
// (the built-in store's copySenderKeyState refusal is
// exactly what a permissive host store lacks). Everything
// else delegates to the in-memory store.
const permissiveStore = (inner) => {
	const senderStates = new Map()
	const clone = (state) => ({
		...state,
		chainKey: new Uint8Array(state.chainKey),
		signingPublicKey: new Uint8Array(state.signingPublicKey),
		...(state.signingPrivateKey !== undefined ? { signingPrivateKey: new Uint8Array(state.signingPrivateKey) } : {}),
		skippedMessageKeys: state.skippedMessageKeys.map((entry) => ({ iteration: entry.iteration, messageKey: new Uint8Array(entry.messageKey) }))
	})
	const store = new Proxy(inner, {
		get(target, prop) {
			if (prop === 'loadSenderKeyState') {
				return async (key) => {
					const held = senderStates.get(key)
					return held === undefined ? undefined : clone(held)
				}
			}

			if (prop === 'saveSenderKeyState') {
				return async (key, state) => {
					senderStates.set(key, clone(state))
				}
			}

			if (prop === 'deleteSenderKeyState') {
				return async (key) => {
					senderStates.delete(key)
				}
			}

			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	return { store, senderStates }
}

const OWN_KEY = `own:${GROUP}`

const seedForgedOwnState = async (forgedPair) => {
	const { store, senderStates } = permissiveStore(new InMemorySignalStore())
	const creator = new EngineSignalProvider(store)
	await creator.createGroupSession(GROUP)
	const genuine = senderStates.get(OWN_KEY)
	assert.ok(genuine !== undefined && genuine.signingPrivateKey !== undefined, 'own state seeded')
	// The distributionMessage names the genuine signing
	// key; a permissive store handing back a state whose
	// distribution was never recorded (or was rebuilt
	// over the forged pair) is the probe's shape — drop
	// it so only the signing verdict can refuse.
	const { distributionMessage: _dropped, ...rest } = genuine
	senderStates.set(OWN_KEY, { ...rest, signingPublicKey: forgedPair.publicKey, signingPrivateKey: forgedPair.privateKey })
	return store
}

const prefixed = (pub) => Buffer.concat([Buffer.from([5]), pub])

test('fix1234: provider refuses to encrypt under a zero-derived signing key from a permissive store', async () => {
	const zeroPriv = Buffer.alloc(32)
	const forged = { publicKey: prefixed(deriveX25519PublicKey(zeroPriv)), privateKey: zeroPriv }
	const store = await seedForgedOwnState(forged)
	// A fresh provider instance has no in-memory own-state
	// cache, so its encrypt loads the state through the
	// permissive store — the load guard is the only thing
	// between it and a forgeable signature.
	const provider = new EngineSignalProvider(store)
	assert.notEqual(await codeOf(() => provider.encryptForGroup(GROUP, enc.encode('hello group'))), 'NO-THROW')
})

test('fix1234: provider refuses a uniform-fill signing key the same way', async () => {
	const fillPriv = Buffer.alloc(32, 0xff)
	const forged = { publicKey: prefixed(deriveX25519PublicKey(fillPriv)), privateKey: fillPriv }
	const store = await seedForgedOwnState(forged)
	const provider = new EngineSignalProvider(store)
	assert.notEqual(await codeOf(() => provider.encryptForGroup(GROUP, enc.encode('hello group'))), 'NO-THROW')
})

test('fix1234: control — the genuine own state still encrypts', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.createGroupSession(GROUP)
	assert.equal(await codeOf(() => provider.encryptForGroup(GROUP, enc.encode('hello group'))), 'NO-THROW')
})
