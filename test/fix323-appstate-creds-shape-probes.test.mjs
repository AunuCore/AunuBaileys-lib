// fix323-appstate-creds-shape-probes.test.mjs — batch 3.0.23
// item 75 (HB-1004 addendum 219), F2 slice: Array.isArray /
// instanceof probes on revoked proxies threw raw TypeErrors
// across the creds, pairing and app-state key surfaces, the
// pairing-reference extractor broke its never-throws
// contract, and deriveAppStateKeyMaterial judged a
// shadowed length claim before handing the view to HKDF.
// Every probe now answers through guarded predicates, so
// each site's structured refusal speaks.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { buildPairingCompanionHelloNode, extractPairingReference } from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore, normalizeCredentials, normalizeKeyMaterial, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { deriveAppStateKeyMaterial } from '../dist/esm/services/appstate.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const validRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net' }
	}
}

test('HB-1004 add.219: revoked appStateSyncKeys / collections / entries take the structured creds refusal', () => {
	assert.throws(() => normalizeCredentials({ ...validRaw(), appStateSyncKeys: revoked([]) }), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials({ ...validRaw(), appStateSyncKeys: [revoked({})] }), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials({ ...validRaw(), appStateCollections: revoked({}) }), hasCode('session/bad-credentials'))
	assert.throws(
		() =>
			normalizeCredentials({
				...validRaw(),
				appStateCollections: { regular: { version: 0, hash: Buffer.alloc(128).toString('base64'), indexValueMap: revoked({}) } }
			}),
		hasCode('session/bad-credentials')
	)
})

test('HB-1004 add.219: revoked key material, pairs and byte fields refuse structured at every creds boundary', () => {
	assert.throws(() => normalizeKeyMaterial(revoked(new Uint8Array(32)), 32, 'k'), hasCode('session/bad-key-material'))
	assert.throws(() => normalizeCredentials({ ...validRaw(), identityKey: revoked({}) }), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials({ ...validRaw(), accountDetails: revoked(new Uint8Array(4)) }), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials({ ...validRaw(), pairingCodeRef: revoked(new Uint8Array(4)) }), hasCode('session/bad-credentials'))
	const creds = normalizeCredentials(validRaw())
	assert.throws(() => snapshotCredentials({ ...creds, advSecretKey: revoked(new Uint8Array(32)) }), hasCode('session/bad-credentials'))
	assert.throws(
		() => snapshotCredentials({ ...creds, identityKey: { publicKey: revoked(new Uint8Array(32)), privateKey: creds.identityKey.privateKey } }),
		hasCode('session/bad-credentials')
	)
})

test('HB-1004 add.219: MemoryCredsStore.save refuses a revoked pair guard structured', async () => {
	const store = new MemoryCredsStore()
	const creds = normalizeCredentials(validRaw())
	await assert.rejects(() => store.save({ ...creds, identityKey: revoked({}) }), hasCode('session/bad-credentials'))
	await store.save(creds)
	assert.ok(await store.load())
})

test('HB-1004 add.219: PairingMachine options and snapshot probes refuse revoked shapes structured', () => {
	assert.throws(() => new PairingMachine(revoked({})), hasCode('session/bad-pairing-config'))
	const machine = new PairingMachine()
	assert.throws(() => machine.restoreAttemptWindow(revoked({})), hasCode('session/bad-pairing-window'))
	machine.restoreAttemptWindow({ attempts: 1, windowStartedAt: 1000 })
})

test('HB-1004 add.219: companion-hello ephemeral probe and extractor totality survive revoked values', () => {
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '628123456789', code: 'ABCD1234', ephemeralPublicKey: revoked(new Uint8Array(32)) }),
		hasCode('session/bad-pairing-ephemeral')
	)
	assert.throws(() => buildPairingCompanionHelloNode(revoked({})), (err) => err instanceof KernelError)
	// The extractor is total: unreadable nodes answer undefined, never a raw throw.
	assert.equal(extractPairingReference(revoked({ tag: 'iq', attrs: {}, content: [] })), undefined)
	assert.equal(
		extractPairingReference({ tag: 'iq', attrs: {}, content: revoked([]) }),
		undefined
	)
	assert.equal(
		extractPairingReference({
			tag: 'iq',
			attrs: {},
			content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: revoked(new Uint8Array(3)) }] }]
		}),
		undefined
	)
	// Control: a readable ref still extracts.
	const ref = extractPairingReference({
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: new Uint8Array([1, 2, 3]) }] }]
	})
	assert.deepEqual([...ref], [1, 2, 3])
})

test('HB-1004 add.219: deriveAppStateKeyMaterial judges intrinsic length — shadow claims and revoked views refuse structured', () => {
	const shadow32 = new Proxy(new Uint8Array(16), {
		get(target, prop, receiver) {
			if (prop === 'length' || prop === 'byteLength') {
				return 32
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	assert.throws(() => deriveAppStateKeyMaterial(new Uint8Array([1]), shadow32), hasCode('service/requires-app-state-keys'))
	assert.throws(() => deriveAppStateKeyMaterial(revoked(new Uint8Array(4)), new Uint8Array(32)), hasCode('service/requires-app-state-keys'))
	assert.throws(() => deriveAppStateKeyMaterial(new Uint8Array([1]), revoked(new Uint8Array(32))), hasCode('service/requires-app-state-keys'))
	const material = deriveAppStateKeyMaterial(new Uint8Array([1, 2]), new Uint8Array(32).fill(7))
	assert.equal(material.indexKey.length, 32)
	assert.deepEqual([...material.keyId], [1, 2])
})
