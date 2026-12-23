// fix325-coord4-noise-unknown-keys.test.mjs — batch 3.0.25
// COORD4 item 297 (HB-729 addendum 27).
//
// The Noise surfaces dropped typo'd option keys in
// silence: a misspelled partial-frame deadline fell back
// to 30 s, a misspelled cert clock pin fell back to the
// wall clock, a misspelled transport counter resumed at
// zero. Unknown keys refuse structured on all four
// surfaces.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	NoiseInitiator,
	NoiseResponder,
	STREAM_HEADER,
	TransportCipher,
	encodeCertificateDetails,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'

const FAR_FUTURE = 4_102_444_800

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const buildChain = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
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
	return { chain: { leaf, intermediate }, serverIdentity }
}

const initiatorOptions = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identity,
		prologue: STREAM_HEADER,
		clientPayload: composeClientPayload(
			{ identityKey: identity, noiseKey: noise, registrationId: 4242, me: { id: '628111@s.whatsapp.net' } },
			{}
		),
		...extra
	}
}

test('item 297 / HB-729 add. 27: FrameReassembler refuses a typo deadline key', () => {
	assert.throws(() => new FrameReassembler({ partialFrameTimeoutMS: 5 }), isCode('session/bad-frame-options'))
	assert.doesNotThrow(() => new FrameReassembler({ partialFrameTimeoutMs: 5 }))
})

test('item 297 / HB-729 add. 27: TransportCipher refuses a typo counter key', () => {
	const key = Buffer.alloc(32, 1)
	// Batch 3.1.1 amendment (fix1782): equal send/receive keys are
	// refused, so the fixture keys differ per direction.
	const other = Buffer.alloc(32, 2)
	assert.throws(() => new TransportCipher(key, other, { sendd: 5 }), isCode('session/bad-counter'))
	assert.doesNotThrow(() => new TransportCipher(key, other, { send: 5, receive: 2 }))
})

test('item 297 / HB-729 add. 27: NoiseInitiator refuses a typo cert-clock key', () => {
	assert.throws(() => new NoiseInitiator(initiatorOptions({ certNowSecond: 1_700_000_000 })), isCode('session/bad-noise-options'))
	assert.doesNotThrow(() => new NoiseInitiator(initiatorOptions({ certNowSeconds: 1_700_000_000 })))
})

test('item 297 / HB-729 add. 27: NoiseResponder refuses an unknown key', () => {
	const { chain, serverIdentity } = buildChain()
	const valid = { identity: serverIdentity, prologue: STREAM_HEADER, certChain: chain }
	assert.throws(() => new NoiseResponder({ ...valid, certChains: chain }), isCode('session/bad-noise-options'))
	assert.doesNotThrow(() => new NoiseResponder(valid))
})
