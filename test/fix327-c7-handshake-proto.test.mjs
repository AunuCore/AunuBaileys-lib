// fix327-c7-handshake-proto.test.mjs — batch 3.0.27
// cluster C7 items 60 (HB-609 addendum 113) and 64
// (HB-609 addendum 114).
//
// Item 60: decodeHandshakeMessage never asserted wire
// types — a known variant field arriving with the wrong
// wire type was silently ignored (or, for wire 1/5, read
// as bytes), and two variant kinds in one message decoded
// as whichever branch ran first.
// Item 64: duplicate known fields decoded first-wins with
// no error, letting a peer smuggle a second interpretation
// of the same handshake past the decoder.
// The decoder now asserts wire types, requires exactly one
// variant, and refuses duplicate known fields — the same
// discipline the certificate-details decoder already had.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ProtoWriter, decodeHandshakeMessage, encodeClientHello, encodeServerHello } from '../dist/esm/kernel/session/index.js'

const EPHEMERAL = Buffer.alloc(32, 3)
const isBadHandshake = (err) => err?.code === 'session/bad-handshake'

const serverHelloBody = () =>
	new ProtoWriter().bytesField(1, EPHEMERAL).bytesField(2, Buffer.alloc(48, 4)).bytesField(3, Buffer.from('cert')).finish()

test('HB-609 add.113: two variant kinds in one message are refused', () => {
	const dual = new ProtoWriter().bytesField(2, new ProtoWriter().bytesField(1, EPHEMERAL).finish()).bytesField(3, serverHelloBody()).finish()
	assert.throws(() => decodeHandshakeMessage(dual), isBadHandshake)
})

test('HB-609 add.113: a variant field with the wrong wire type is refused, not ignored', () => {
	// Field 2 as a varint beside a valid server hello: the
	// malformed client-hello field used to be skipped and
	// the message decoded as a clean serverHello.
	const wrongWire = new ProtoWriter().varintField(2, 7).bytesField(3, serverHelloBody()).finish()
	assert.throws(() => decodeHandshakeMessage(wrongWire), isBadHandshake)
})

test('HB-609 add.113: an inner field with wire type 5 is refused, not read as bytes', () => {
	// Server-hello body whose ephemeral (field 1) arrives as
	// wire 5 (32-bit): readProtoFields exposes its 4 bytes,
	// and the decoder used to accept them as the ephemeral.
	const body = Buffer.concat([
		Buffer.from([0x0d, 1, 2, 3, 4]),
		new ProtoWriter().bytesField(2, Buffer.alloc(48, 4)).bytesField(3, Buffer.from('cert')).finish()
	])
	const message = new ProtoWriter().bytesField(3, body).finish()
	assert.throws(() => decodeHandshakeMessage(message), isBadHandshake)
})

test('HB-609 add.114: a duplicate variant field is refused, not first-wins', () => {
	const helloA = new ProtoWriter().bytesField(1, Buffer.alloc(32, 1)).finish()
	const helloB = new ProtoWriter().bytesField(1, Buffer.alloc(32, 2)).finish()
	const duplicate = new ProtoWriter().bytesField(2, helloA).bytesField(2, helloB).finish()
	assert.throws(() => decodeHandshakeMessage(duplicate), isBadHandshake)
})

test('HB-609 add.114: a duplicate inner field is refused, not first-wins', () => {
	const body = new ProtoWriter()
		.bytesField(1, Buffer.alloc(32, 1))
		.bytesField(1, Buffer.alloc(32, 2))
		.bytesField(2, Buffer.alloc(48, 4))
		.bytesField(3, Buffer.from('cert'))
		.finish()
	const message = new ProtoWriter().bytesField(3, body).finish()
	assert.throws(() => decodeHandshakeMessage(message), isBadHandshake)
})

test('HB-609 add.113/114 controls: well-formed messages still decode', () => {
	const hello = decodeHandshakeMessage(encodeClientHello(EPHEMERAL))
	assert.equal(hello.kind, 'clientHello')
	assert.deepEqual([...hello.ephemeral], [...EPHEMERAL])
	const server = decodeHandshakeMessage(
		encodeServerHello({ ephemeral: EPHEMERAL, encryptedStatic: Buffer.alloc(48, 4), encryptedPayload: Buffer.from('cert') })
	)
	assert.equal(server.kind, 'serverHello')
	assert.deepEqual([...server.hello.ephemeral], [...EPHEMERAL])
})
