// fix326-b8-cert-not-before.test.mjs — HB-1085 (batch 3.0.26
// item 58): verifyCertChain enforced only the notAfter edge of
// the validity window — a root-signed certificate valid only
// in the future verified as current. Both leaf and
// intermediate notBefore edges are now enforced with a small
// clock-skew tolerance. Fails when the fix is neutralized
// (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { encodeCertificateDetails, generateX25519KeyPair, verifyCertChain, xeddsaSign } from '../dist/esm/kernel/session/index.js'

const NOW = 1_800_000_000
const FAR_FUTURE = 4_102_444_800

const buildChain = ({ leafNotBefore, intermediateNotBefore } = {}) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		...(intermediateNotBefore !== undefined ? { notBefore: intermediateNotBefore } : {}),
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		...(leafNotBefore !== undefined ? { notBefore: leafNotBefore } : {}),
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { chain: { leaf, intermediate }, rootPair, serverIdentity }
}

const isNotYetValid = (error) => error?.code === 'session/cert-not-yet-valid'

test('HB-1085: a leaf certificate valid only in the future is refused', () => {
	const { chain, rootPair } = buildChain({ leafNotBefore: NOW + 86_400 })
	assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0, NOW), isNotYetValid)
})

test('HB-1085: an intermediate certificate valid only in the future is refused', () => {
	const { chain, rootPair } = buildChain({ intermediateNotBefore: NOW + 86_400 })
	assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0, NOW), isNotYetValid)
})

test('HB-1085 control: a notBefore inside the skew tolerance verifies', () => {
	const { chain, rootPair, serverIdentity } = buildChain({ leafNotBefore: NOW + 60, intermediateNotBefore: NOW - 1000 })
	const key = verifyCertChain(chain, rootPair.publicKey, 0, NOW)
	assert.deepEqual(key, Buffer.from(serverIdentity.publicKey))
})
