// fix315-n-handshake.test.mjs — HB-1020 regression tests.
//
// The live server dropped every v3 handshake (WS close 1006)
// because three wire transcriptions were wrong at once:
//   1. HandshakeMessage outer variant fields are 2/3/4
//      (clientHello/serverHello/clientFinish), not 1/2/3 — the
//      server saw no client hello at all.
//   2. CertificateDetails is serial = 1, issuerSerial = 2,
//      key = 3, notBefore = 4, notAfter = 5 (all varint except
//      the key) — not issuer/subject strings with key = 5.
//   3. Certificate signatures are XEdDSA over Curve25519 keys,
//      not plain Ed25519.
// Fully offline: golden bytes + cross-checks against the signal
// engine's own signature verification.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	decodeCertificateDetails,
	decodeHandshakeMessage,
	encodeCertificateDetails,
	encodeClientFinish,
	encodeClientHello,
	encodeServerHello,
	generateX25519KeyPair,
	verifyCertChain,
	xeddsaSign,
	xeddsaVerify
} from '../dist/esm/kernel/session/index.js'
import { engine } from '../dist/esm/signal/engine-api.js'

test('HB-1020: clientHello carries outer field 2, inner ephemeral field 1', () => {
	const ephemeral = Buffer.alloc(32, 7)
	const hello = encodeClientHello(ephemeral)
	// Outer tag 0x12 = field 2, wire type 2; length 34; inner tag
	// 0x0a = field 1, wire type 2; length 32; then the key bytes.
	assert.equal(hello[0], 0x12)
	assert.equal(hello[1], 34)
	assert.equal(hello[2], 0x0a)
	assert.equal(hello[3], 32)
	assert.deepEqual(Buffer.from(hello.subarray(4)), ephemeral)
	const decoded = decodeHandshakeMessage(hello)
	assert.equal(decoded.kind, 'clientHello')
	assert.deepEqual(Buffer.from(decoded.ephemeral), ephemeral)
})

test('HB-1020: serverHello outer field 3 and clientFinish outer field 4 round-trip', () => {
	const serverHello = encodeServerHello({
		ephemeral: Buffer.alloc(32, 1),
		encryptedStatic: Buffer.alloc(48, 2),
		encryptedPayload: Buffer.alloc(10, 3)
	})
	assert.equal(serverHello[0], 0x1a) // field 3, wire type 2
	const decodedServer = decodeHandshakeMessage(serverHello)
	assert.equal(decodedServer.kind, 'serverHello')
	assert.equal(decodedServer.hello.ephemeral.length, 32)
	assert.equal(decodedServer.hello.encryptedStatic.length, 48)

	const finish = encodeClientFinish({
		encryptedStatic: Buffer.alloc(48, 4),
		encryptedPayload: Buffer.alloc(20, 5)
	})
	assert.equal(finish[0], 0x22) // field 4, wire type 2
	const decodedFinish = decodeHandshakeMessage(finish)
	assert.equal(decodedFinish.kind, 'clientFinish')
	assert.equal(decodedFinish.finish.encryptedStatic.length, 48)
	assert.equal(decodedFinish.finish.encryptedPayload.length, 20)
})

test('HB-1020: certificate details use the wire layout serial/issuerSerial/key/notBefore/notAfter', () => {
	const key = Buffer.alloc(32, 9)
	const encoded = encodeCertificateDetails({
		serial: 1,
		issuerSerial: 0,
		key,
		notBefore: 1700000000,
		notAfter: 4102444800
	})
	// Field tags in order: 1 varint (0x08), 2 varint (0x10),
	// 3 bytes (0x1a), 4 varint (0x20), 5 varint (0x28).
	assert.equal(encoded[0], 0x08)
	assert.equal(encoded[2], 0x10)
	assert.equal(encoded[4], 0x1a)
	assert.equal(encoded[5], 32)
	const decoded = decodeCertificateDetails(encoded)
	assert.equal(decoded.serial, 1)
	assert.equal(decoded.issuerSerial, 0)
	assert.deepEqual(Buffer.from(decoded.key), key)
	assert.equal(decoded.notBefore, 1700000000)
	assert.equal(decoded.notAfter, 4102444800)
})

test('HB-1020: XEdDSA signatures verify across implementations', () => {
	const pair = generateX25519KeyPair()
	const message = Buffer.from('hb1020-cross-check')
	const signature = xeddsaSign(pair, message)
	assert.equal(xeddsaVerify(pair.publicKey, message, signature), true)
	const prefixed = Buffer.concat([Buffer.of(5), pair.publicKey])
	assert.equal(engine.curve.verifySignature(prefixed, message, signature), true)
	const engineSignature = engine.curve.calculateSignature(pair.privateKey, message)
	assert.equal(xeddsaVerify(pair.publicKey, message, engineSignature), true)
	assert.equal(xeddsaVerify(pair.publicKey, Buffer.from('tampered'), signature), false)
})

test('HB-1020: a rig-issued XEdDSA certificate chain verifies end to end', () => {
	const rootPair = generateX25519KeyPair()
	const intermediatePair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		issuerSerial: 0,
		key: intermediatePair.publicKey,
		notAfter: 4102444800
	})
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		issuerSerial: 1,
		key: serverIdentity.publicKey,
		notAfter: 4102444800
	})
	const chain = {
		intermediate: { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) },
		leaf: { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	}
	const certified = verifyCertChain(chain, rootPair.publicKey, 0)
	assert.deepEqual(Buffer.from(certified), Buffer.from(serverIdentity.publicKey))
})
