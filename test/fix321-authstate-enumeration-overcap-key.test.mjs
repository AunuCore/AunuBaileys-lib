// Fix 3.0.21 regression tests — HB-1015 addendum 21: one over-cap
// key in a namespace wedged every adapter enumeration. The strict
// listing asserted the key cap over the whole namespace before the
// suffix filters ran, so sessionAddresses(), preKeyIds() and the
// current-signed-pre-key lookup all failed corrupt-record while
// per-id loads kept working.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const OVER_CAP_SUFFIX = 'x'.repeat(1_100)

const seededAuth = async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	await auth.signalStore.saveIdentity(identity)
	await auth.signalStore.saveRegistrationId(1234)
	const preKeys = await donor.generatePreKeys(1, 2)
	for (const record of preKeys) {
		await auth.signalStore.savePreKey(record)
	}

	const signed = await donor.generateSignedPreKey(1)
	await auth.signalStore.saveSignedPreKey(signed)
	// A genuine session record under a normal address.
	const peer = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await peer.ownPreKeyBundle({ oneTimeCount: 1 })
	const seeder = new EngineSignalProvider(auth.signalStore)
	await seeder.processPeerBundle('628222', {
		registrationId: await peer.registrationId(),
		identityKey: (await peer.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await seeder.encryptForPeer('628222', new TextEncoder().encode('seed'))
	return { backend, auth, signed }
}

test('HB-1015 add. 21: one over-cap namespace key does not wedge enumerations', async () => {
	const { backend, auth, signed } = await seededAuth()
	// Foreign over-cap rows inside our namespaces, written behind
	// the adapter's back (the backend's own key check refuses
	// them, so seed the map the way a foreign writer's row would
	// already exist in a real backend).
	const entries = backend.entries ?? backend['entries']
	assert.ok(entries instanceof Map, 'test reaches the memory backend map')
	entries.set(`default:session:${OVER_CAP_SUFFIX}`, '{"foreign":true}')
	entries.set(`default:pre-key:${OVER_CAP_SUFFIX}`, '{"foreign":true}')
	entries.set(`default:signed-pre-key:${OVER_CAP_SUFFIX}`, '{"foreign":true}')
	entries.set(`default:peer-identity:${OVER_CAP_SUFFIX}`, 'AAAA')

	assert.deepEqual(await auth.signalStore.sessionAddresses(), ['628222.0'])
	assert.deepEqual(await auth.signalStore.preKeyIds(), [1, 2])
	assert.deepEqual(await auth.signalStore.signedPreKeyIds(), [1])
	const current = await auth.signalStore.loadSignedPreKey()
	assert.equal(current.keyId, signed.keyId)
	assert.deepEqual(await auth.signalStore.peerIdentityIds(), ['628222.0'])
})

test('HB-1015 add. 21: the enumeration walk cap is paid once, never re-listed', async () => {
	// The skip-over-cap listing must judge ONE backend answer:
	// re-listing after a walk-cap refusal walked the elements
	// twice and discarded the first verdict. Since HB-1015
	// addendum 36 the walk counts deduplicated accepted keys
	// and is bounded by the trim walk (1.000.000), so the
	// refusal now lands one read past that bound — still
	// paid exactly once.
	const counter = { reads: 0, listCalls: 0 }
	const backend = {
		get: async () => undefined,
		set: async () => {},
		delete: async () => {},
		list: async () => {
			counter.listCalls += 1
			return new Proxy([], {
				get(target, prop, receiver) {
					if (prop === Symbol.iterator) {
						return function* () {
							for (let i = 0; i < 1_000_005; i += 1) {
								counter.reads += 1
								yield 'default:session:6281281@s.whatsapp.net.0'
							}
						}
					}

					return Reflect.get(target, prop, receiver)
				}
			})
		}
	}
	const auth = makeAuthStateFromStore(backend)
	await assert.rejects(
		() => auth.signalStore.sessionAddresses(),
		(error) => error?.code === 'auth-state/corrupt-record'
	)
	assert.equal(counter.listCalls, 1)
	assert.ok(counter.reads <= 1_000_001, `element reads ${counter.reads}`)
})

test('HB-1015 add. 21 control: per-id loads keep working beside the over-cap key', async () => {
	const { backend, auth } = await seededAuth()
	const entries = backend.entries ?? backend['entries']
	entries.set(`default:session:${OVER_CAP_SUFFIX}`, '{"foreign":true}')
	assert.ok(await auth.signalStore.loadSession('628222.0'))
	assert.ok(await auth.signalStore.loadPreKey(1))
})
