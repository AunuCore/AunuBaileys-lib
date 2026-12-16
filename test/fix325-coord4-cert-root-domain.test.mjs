// fix325-coord4-cert-root-domain.test.mjs — batch 3.0.25
// COORD4 item 296 (HB-974 addendum 55).
//
// The certificate-root override took no domain check: a
// fractional serial or a 31-byte root key constructed
// cleanly and then blamed the peer's chain
// (cert-issuer-serial / cert-intermediate-signature).
// The override refuses at construction, and
// verifyCertChain refuses it directly.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	NoiseInitiator,
	STREAM_HEADER,
	encodeCertificateDetails,
	generateX25519KeyPair,
	verifyCertChain,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'

const FAR_FUTURE = 4_102_444_800

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const rootPair = generateX25519KeyPair()
const serverIdentity = generateX25519KeyPair()

const buildChain = () => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		issuerSerial: 0,
		key: intermediatePair.publicKey
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const initiatorOptions = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const payload = composeClientPayload(
		{
			identityKey: identity,
			noiseKey: noise,
			registrationId: 4242,
			me: { id: '628111@s.whatsapp.net' }
		},
		{}
	)
	return {
		identity,
		prologue: STREAM_HEADER,
		clientPayload: payload,
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		...extra
	}
}

test('item 296 / HB-974 add. 55: a fractional certRootSerial refuses at construction', () => {
	assert.throws(() => new NoiseInitiator(initiatorOptions({ certRootSerial: 0.5 })), isCode('session/bad-noise-options'))
	assert.throws(() => new NoiseInitiator(initiatorOptions({ certRootSerial: -1 })), isCode('session/bad-noise-options'))
	assert.throws(() => new NoiseInitiator(initiatorOptions({ certRootSerial: Number.NaN })), isCode('session/bad-noise-options'))
})

test('item 296 / HB-974 add. 55: a non-32-byte certRootPublicKey refuses at construction', () => {
	assert.throws(() => new NoiseInitiator(initiatorOptions({ certRootPublicKey: Buffer.alloc(31) })), isCode('session/bad-noise-options'))
	assert.throws(() => new NoiseInitiator(initiatorOptions({ certRootPublicKey: Buffer.alloc(33) })), isCode('session/bad-noise-options'))
})

test('item 296 / HB-974 add. 55: verifyCertChain refuses an out-of-domain root directly', () => {
	const chain = buildChain()
	assert.throws(() => verifyCertChain(chain, rootPair.publicKey, Number.NaN, 1_700_000_000), isCode('session/bad-certificate'))
	assert.throws(() => verifyCertChain(chain, Buffer.alloc(31), 0, 1_700_000_000), isCode('session/bad-certificate'))
})

test('item 296 control: a genuine root override constructs and verifies', () => {
	const initiator = new NoiseInitiator(initiatorOptions())
	assert.ok(initiator.clientHello().length > 0)
	const certified = verifyCertChain(buildChain(), rootPair.publicKey, 0, 1_700_000_000)
	assert.deepEqual(Buffer.from(certified), Buffer.from(serverIdentity.publicKey))
})
