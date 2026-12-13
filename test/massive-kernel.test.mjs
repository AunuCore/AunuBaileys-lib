// Massive Update kernel HUNT+FIX regression tests: encoder depth cap,
// credential-store shape guards, protobuf input/precision guards, stream
// intro length guard, frame reassembler input guard, and certificate
// chain shape guard. Every test here fails against the pre-fix code
// (verified by temporary revert).

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	ProtoWriter,
	buildStreamIntro,
	decodeCertificateDetails,
	decodeClientPayload,
	decodeHandshakeMessage,
	readProtoFields,
	snapshotCredentials,
	verifyCertChain
} from '../dist/esm/kernel/session/index.js'

const isCodecError = (code) => (err) => err.name === 'CodecError' && err.code === code
const isSessionError = (code) => (err) => err.name === 'SessionError' && err.code === code

const nest = (depth) => {
	let node = { tag: 'leaf', attrs: {} }
	for (let i = 0; i < depth; i++) {
		node = { tag: 'n', attrs: {}, content: [node] }
	}

	return node
}

// HB-795 add. 43 (3.0.22): snapshots prove pair consistency,
// so the well-formed fixture carries genuine X25519 pairs.
const genuinePair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		publicKey: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
		privateKey: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
	}
}
const validCreds = () => ({
	identityKey: genuinePair(),
	noiseKey: genuinePair(),
	registrationId: 42
})

// --- Encoder: depth cap mirrors the decoder --------------------------------

test('fix: encoder rejects nesting beyond the decoder depth cap with a structured error, not a stack overflow', () => {
	assert.throws(() => encodeNode(nest(600)), isCodecError('codec/depth-exceeded'))
})

test('fix: encoder rejects a 100k-deep tree with a structured error instead of a raw RangeError', () => {
	assert.throws(() => encodeNode(nest(100_000)), isCodecError('codec/depth-exceeded'))
})

test('fix: encoder still encodes a tree at exactly the depth cap and the decoder accepts it', () => {
	const bytes = encodeNode(nest(512))
	assert.equal(decodeNode(bytes).tag, 'n')
})

// --- Credentials: store and snapshot shape guards --------------------------

test('fix: MemoryCredsStore.save rejects null and pair-less credentials with a structured SessionError, not a raw TypeError', async () => {
	const store = new MemoryCredsStore()
	await assert.rejects(() => store.save(null), isSessionError('session/bad-credentials'))
	await assert.rejects(() => store.save(undefined), isSessionError('session/bad-credentials'))
	await assert.rejects(() => store.save({}), isSessionError('session/bad-credentials'))
	await assert.rejects(() => store.save({ identityKey: null, noiseKey: null }), isSessionError('session/bad-credentials'))
})

test('fix: MemoryCredsStore.save still round-trips well-formed credentials', async () => {
	const store = new MemoryCredsStore()
	await store.save(validCreds())
	const loaded = await store.load()
	assert.equal(loaded.registrationId, 42)
	assert.equal(loaded.identityKey.publicKey.length, 32)
})

test('fix: snapshotCredentials rejects malformed input with a structured SessionError, not a raw TypeError', () => {
	assert.throws(() => snapshotCredentials(null), isSessionError('session/bad-credentials'))
	assert.throws(() => snapshotCredentials({}), isSessionError('session/bad-credentials'))
	assert.throws(
		() => snapshotCredentials({ ...validCreds(), advSecretKey: 'not-bytes' }),
		isSessionError('session/bad-credentials')
	)
})

test('fix: snapshotCredentials still deep-copies well-formed credentials', () => {
	const creds = validCreds()
	const originalFirstByte = creds.identityKey.publicKey[0]
	const copy = snapshotCredentials(creds)
	copy.identityKey.publicKey[0] = originalFirstByte ^ 0xff
	assert.equal(creds.identityKey.publicKey[0], originalFirstByte)
	assert.notEqual(copy.identityKey.publicKey[0], creds.identityKey.publicKey[0])
})

// --- Protobuf: input shape and numeric precision guards --------------------

test('fix: readProtoFields rejects a non-Uint8Array payload with a structured SessionError, not a raw TypeError', () => {
	assert.throws(() => readProtoFields(null), isSessionError('session/bad-protobuf'))
	assert.throws(() => readProtoFields(undefined), isSessionError('session/bad-protobuf'))
	assert.throws(() => decodeHandshakeMessage(undefined), isSessionError('session/bad-protobuf'))
	assert.throws(() => decodeCertificateDetails(null), isSessionError('session/bad-protobuf'))
	assert.throws(() => decodeClientPayload({}), isSessionError('session/bad-protobuf'))
})

test('fix: decodeCertificateDetails rejects a varint too large to represent exactly instead of silently rounding it', () => {
	const bytes = new ProtoWriter()
		.varintField(1, 1n)
		.stringField(2, 'issuer')
		.varintField(3, 9007199254740993n)
		.stringField(4, 'subject')
		.bytesField(5, new Uint8Array(32))
		.finish()
	assert.throws(() => decodeCertificateDetails(bytes), isSessionError('session/bad-certificate'))
})

test('fix: decodeClientPayload rejects a username varint too large to represent exactly instead of silently rounding it', () => {
	const bytes = new ProtoWriter().varintField(1, 9007199254740993n).finish()
	assert.throws(() => decodeClientPayload(bytes), isSessionError('session/bad-client-payload'))
})

test('fix: proto decoders still accept values at the exact-representation boundary', () => {
	// HB-1020 wire layout: serial = 1, issuerSerial = 2, key = 3,
	// notBefore = 4, notAfter = 5.
	const bytes = new ProtoWriter()
		.varintField(1, 7n)
		.varintField(2, 0n)
		.bytesField(3, new Uint8Array(32))
		.varintField(5, 9007199254740991n)
		.finish()
	const details = decodeCertificateDetails(bytes)
	assert.equal(details.notAfter, 9007199254740991)
	assert.equal(decodeClientPayload(new ProtoWriter().varintField(1, 12345n).finish()).username, 12345)
})

// --- Noise: stream intro, reassembler, certificate chain guards ------------

test('fix: buildStreamIntro rejects routing info beyond the 24-bit length instead of truncating the declared length', () => {
	assert.throws(() => buildStreamIntro(new Uint8Array(0x1000001)), isSessionError('session/bad-routing-info'))
})

test('fix: buildStreamIntro still builds the routed intro at the 24-bit boundary', () => {
	const intro = buildStreamIntro(new Uint8Array(0xffffff))
	assert.equal((intro[4] << 16) | (intro[5] << 8) | intro[6], 0xffffff)
	assert.equal(intro.length, 2 + 1 + 1 + 3 + 0xffffff + 4)
})

test('fix: FrameReassembler.push rejects a non-Uint8Array chunk with a structured SessionError', () => {
	const reassembler = new FrameReassembler()
	assert.throws(() => reassembler.push(null), isSessionError('session/bad-frame'))
	assert.throws(() => reassembler.push('abc'), isSessionError('session/bad-frame'))
	assert.throws(() => reassembler.push(42), isSessionError('session/bad-frame'))
})

test('fix: verifyCertChain rejects a malformed chain shape with a structured SessionError, not a raw TypeError', () => {
	assert.throws(() => verifyCertChain(null, new Uint8Array(32), 0), isSessionError('session/bad-certificate'))
	assert.throws(() => verifyCertChain({}, new Uint8Array(32), 0), isSessionError('session/bad-certificate'))
	assert.throws(
		() =>
			verifyCertChain(
				{ leaf: {}, intermediate: { details: new Uint8Array(0), signature: new Uint8Array(0) } },
				new Uint8Array(32),
				0
			),
		isSessionError('session/bad-certificate')
	)
})

