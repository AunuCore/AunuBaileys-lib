// fix327-c7-noise-buffers-counter.test.mjs — batch 3.0.27
// cluster C7 items 58 (HB-1004 addendum 330) and 59
// (HB-974 addendum 69).
//
// Item 58: the Noise identity-key getters (and the
// responder's finish result) handed out the live internal
// buffers — a caller mutating the returned Buffer rewrote
// the handshake's key material. Returned key material is
// now a copy.
// Item 59: TransportCipher coerced a null initial counter
// to 0 via `?? 0` — a null counter silently reused nonce
// 0. Only an omitted counter defaults; null is refused
// with session/bad-counter like every other bad shape.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
	NoiseInitiator,
	NoiseResponder,
	STREAM_HEADER,
	TransportCipher,
	encodeCertificateDetails,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const runHandshake = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const clientIdentity = generateX25519KeyPair()
	const initiator = new NoiseInitiator({
		identity: clientIdentity,
		prologue: STREAM_HEADER,
		clientPayload: Buffer.from('payload'),
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0
	})
	const responder = new NoiseResponder({
		identity: serverIdentity,
		prologue: STREAM_HEADER,
		certChain: buildChain(rootPair, serverIdentity)
	})
	const serverHello = responder.acceptClientHello(initiator.clientHello())
	const clientFinish = initiator.acceptServerHello(serverHello)
	const finish = responder.acceptClientFinish(clientFinish)
	return { initiator, responder, finish, serverIdentity, clientIdentity }
}

test('HB-1004 add.330: serverIdentityKey is a copy, not the live buffer', () => {
	const { initiator, serverIdentity } = runHandshake()
	const exposed = initiator.serverIdentityKey
	assert.ok(exposed)
	assert.deepEqual([...exposed], [...serverIdentity.publicKey])
	exposed[0] ^= 0xff
	exposed[31] ^= 0xff
	const reread = initiator.serverIdentityKey
	assert.deepEqual([...reread], [...serverIdentity.publicKey], 'mutating the returned buffer must not rewrite internal key material')
})

test('HB-1004 add.330: peerIdentityKey and the finish result are copies', () => {
	const { responder, finish, clientIdentity } = runHandshake()
	assert.deepEqual([...finish.clientIdentity], [...clientIdentity.publicKey])
	finish.clientIdentity[0] ^= 0xff
	finish.clientPayload[0] ^= 0xff
	const peer = responder.peerIdentityKey
	assert.deepEqual([...peer], [...clientIdentity.publicKey], 'mutating the finish result must not rewrite internal key material')
	peer[1] ^= 0xff
	assert.deepEqual([...responder.peerIdentityKey], [...clientIdentity.publicKey], 'mutating the getter result must not rewrite internal key material')
})

test('HB-974 add.69: a null initial counter is refused, not coerced to 0', () => {
	const key = Buffer.alloc(32, 7)
	// Batch 3.1.1 amendment (fix1782): equal send/receive keys are
	// refused, so the fixture keys differ per direction.
	const other = Buffer.alloc(32, 8)
	const isBadCounter = (err) => err?.code === 'session/bad-counter'
	assert.throws(() => new TransportCipher(key, other, { send: null }), isBadCounter)
	assert.throws(() => new TransportCipher(key, other, { receive: null }), isBadCounter)
	assert.throws(() => new TransportCipher(key, other, { send: '0' }), isBadCounter, 'control: a string counter already refused')
	// Controls: omitted and explicit-zero counters construct,
	// and explicit 0 encrypts exactly like the default.
	const defaulted = new TransportCipher(key, other)
	const explicit = new TransportCipher(key, other, { send: 0, receive: 0 })
	assert.deepEqual([...defaulted.encrypt(Buffer.from('frame'))], [...explicit.encrypt(Buffer.from('frame'))])
})
