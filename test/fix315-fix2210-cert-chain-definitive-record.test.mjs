// fix2210 (HB-1004 addendum 395): a certificate chain
// carrying a definitive refusal field at any level —
// chain, leaf, intermediate, their byte fields, or the
// root key bytes — still returned the certified key. It
// now refuses with bad-certificate, like the error-only
// chain already did; the responder snapshot judges alike.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	generateX25519KeyPair,
	verifyCertChain,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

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

const bytesWith = (bytes, fields) => Object.assign(Buffer.from(bytes), fields)

for (const [label, mutate] of [
	['chain error', (chain) => { chain.error = 'refused' }],
	['leaf acknowledged-false', (chain) => { chain.leaf = { ...chain.leaf, acknowledged: false } }],
	['intermediate error', (chain) => { chain.intermediate = { ...chain.intermediate, error: 'refused' } }],
	['leaf details bytes error', (chain) => { chain.leaf = { ...chain.leaf, details: bytesWith(chain.leaf.details, { error: 'refused' }) } }],
	['leaf signature bytes acknowledged-false', (chain) => { chain.leaf = { ...chain.leaf, signature: bytesWith(chain.leaf.signature, { acknowledged: false }) } }],
	['intermediate details bytes error', (chain) => { chain.intermediate = { ...chain.intermediate, details: bytesWith(chain.intermediate.details, { error: 'refused' }) } }]
]) {
	test(`fix2210: ${label} refuses verification and responder construction`, () => {
		const chain = buildChain()
		mutate(chain)
		assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0, 1_700_000_000), isCode('session/bad-certificate'))
		assert.throws(
			() => new NoiseResponder({
				identity: generateX25519KeyPair(),
				prologue: Uint8Array.from(STREAM_HEADER),
				certChain: chain
			}),
			isCode('session/bad-noise-options')
		)
	})
}

test('fix2210: root key bytes acknowledged-false refuses verification', () => {
	assert.throws(
		() => verifyCertChain(buildChain(), bytesWith(rootPair.publicKey, { acknowledged: false }), 0, 1_700_000_000),
		isCode('session/bad-certificate')
	)
})

test('fix2210 contrast: an error-only chain refuses verification', () => {
	assert.throws(() => verifyCertChain({ error: 'refused' }, rootPair.publicKey, 0, 1_700_000_000), isCode('session/bad-certificate'))
})

test('fix2210 control: a lawful chain verifies and constructs a responder', () => {
	const chain = buildChain()
	chain.error = ''
	chain.leaf = { ...chain.leaf, acknowledged: true, error: null }
	const certified = verifyCertChain(chain, rootPair.publicKey, 0, 1_700_000_000)
	assert.deepEqual(Buffer.from(certified), Buffer.from(serverIdentity.publicKey))
	const responder = new NoiseResponder({
		identity: generateX25519KeyPair(),
		prologue: Uint8Array.from(STREAM_HEADER),
		certChain: buildChain()
	})
	assert.ok(responder)
})
