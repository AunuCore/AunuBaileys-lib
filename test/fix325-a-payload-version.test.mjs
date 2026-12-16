// fix325-a-payload-version.test.mjs — batch 3.0.25 group A
// items 155, 156, 61, 196, and the payload/version faces of
// item 97 (HB-974 addenda 52/53, HB-945 addendum 2, HB-1000
// addendum 8, HB-729 addendum 23).
//
// Composer parity: the registrationId domain and curve-point
// validity the creds boundary enforces bind at composition
// too; the version resolver's floor read is bounded; the
// certificate clock takes the epoch domain; typo'd option
// keys refuse instead of dropping silently.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload, createClient, createConnectVersionResolver, fetchLatestWaVersion } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { encodeCertificateDetails, generateX25519KeyPair, normalizeCredentials, verifyCertChain, xeddsaSign } from '../dist/esm/kernel/session/index.js'

const unregisteredRaw = (registrationId = 4242) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId
	}
}

const registration = () => ({
	signedPreKey: { keyId: 1, publicKey: generateX25519KeyPair().publicKey, signature: new Uint8Array(64).fill(3) }
})

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 155 / HB-974 add. 52: the composer refuses a registrationId outside [0, 16383]', () => {
	const creds = normalizeCredentials(unregisteredRaw())
	creds.registrationId = 20000
	assert.throws(() => composeClientPayload(creds, {}, registration()), isCode('session/bad-credentials'))

	creds.registrationId = 0xffffffff
	assert.throws(() => composeClientPayload(creds, {}, registration()), isCode('session/bad-credentials'))

	// Controls: the domain edges compose.
	creds.registrationId = 16383
	const payload = composeClientPayload(creds, {}, registration())
	assert.deepEqual([...payload.devicePairingData.eRegid], [0, 0, 0x3f, 0xff])
	creds.registrationId = 0
	assert.ok(composeClientPayload(creds, {}, registration()).devicePairingData)
})

test('item 156 / HB-945 add. 2: the composer refuses all-zero and low-order public keys', () => {
	const creds = normalizeCredentials(unregisteredRaw())
	creds.identityKey.publicKey = new Uint8Array(32)
	assert.throws(() => composeClientPayload(creds, {}, registration()), isCode('session/bad-credentials'))

	const lowOrder = new Uint8Array(32)
	lowOrder[0] = 1
	creds.identityKey.publicKey = lowOrder
	assert.throws(() => composeClientPayload(creds, {}, registration()), isCode('session/bad-credentials'))

	// The signed pre-key face refuses the same material.
	const good = normalizeCredentials(unregisteredRaw())
	const badRegistration = registration()
	badRegistration.signedPreKey.publicKey = new Uint8Array(32)
	assert.throws(() => composeClientPayload(good, {}, badRegistration), isCode('session/bad-credentials'))

	// Control: genuine keys compose.
	assert.ok(composeClientPayload(good, {}, registration()).devicePairingData.eIdent)
})

test('item 97 (payload face) / HB-729 add. 23: typo\'d payload option keys refuse structured', () => {
	const creds = normalizeCredentials(unregisteredRaw())
	assert.throws(() => composeClientPayload(creds, { webSubPlatfor: 3 }, registration()), isCode('session/bad-client-payload-options'))
	assert.throws(
		() => composeClientPayload(creds, { appVersion: { primary: 2, secondary: 3000, tertiary: 1, quaternar: 9 } }, registration()),
		isCode('session/bad-client-payload-options')
	)
	// Control: the correctly spelled pin composes and wins.
	const payload = composeClientPayload(creds, { webSubPlatform: 3 }, registration())
	assert.equal(payload.webInfo.webSubPlatform, 3)
})

test('item 61 / HB-1000 add. 8: the resolver floor read is bounded by the store port timeout', async () => {
	const resolver = createConnectVersionResolver({
		fetchLatest: async () => 'not-a-version',
		storage: {
			read: () => new Promise(() => {}),
			write: async () => {}
		}
	})
	const started = Date.now()
	const resolved = await resolver.resolve()
	assert.ok(Array.isArray(resolved) && resolved.length >= 3, 'resolution degrades to the bundled floor instead of hanging')
	// Two bounded port reads (the store resolve, then the
	// floor read) at the 10 s port bound each: anything
	// under 25 s proves the floor read is bounded too.
	assert.ok(Date.now() - started < 25000, `bounded resolution took ${Date.now() - started}ms`)
})

test('item 97 (version face) / HB-729 add. 23: typo\'d version option keys refuse structured', async () => {
	assert.throws(() => createConnectVersionResolver({ storag: undefined }), isCode('session/bad-version-options'))
	await assert.rejects(() => fetchLatestWaVersion({ timeoutMS: 5 }), isCode('session/bad-version-options'))
})

const buildChain = (notAfter) => {
	const rootPair = generateX25519KeyPair()
	const intermediatePair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, issuerSerial: 0, key: intermediatePair.publicKey, notAfter })
	const leafDetails = encodeCertificateDetails({ serial: 2, issuerSerial: 1, key: serverIdentity.publicKey, notAfter })
	return {
		rootPair,
		chain: {
			intermediate: { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) },
			leaf: { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
		}
	}
}

test('item 196 / HB-974 add. 53: the certificate clock takes the epoch-seconds domain', async () => {
	const { rootPair, chain } = buildChain(1000)
	// An expired chain stays expired at every in-domain
	// reading past its notAfter...
	assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0, 2000), isCode('session/cert-expired'))
	// ...and out-of-domain readings refuse instead of
	// disabling the expiry check.
	for (const bad of [0, -5, Number.NaN, 1.5, 4_102_444_801]) {
		assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0, bad), isCode('session/bad-certificate'), `now=${bad}`)
	}

	// Control: a live chain verifies at an in-domain clock.
	const live = buildChain(4_102_444_800)
	assert.ok(verifyCertChain(live.chain, live.rootPair.publicKey, 0, 1_700_000_000))

	// The client guard refuses 0 at construction too.
	assert.throws(() => createClient({ url: 'ws://rig.invalid', certNowSeconds: 0 }), isCode('config/bad-client-options'))
	const client = createClient({ url: 'ws://rig.invalid', certNowSeconds: 1_700_000_000 })
	await client.end()
})
