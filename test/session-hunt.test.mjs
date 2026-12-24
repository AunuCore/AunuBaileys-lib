// HUNT Gelombang 1-B regression tests: transport lifecycle, backoff
// sanitization, Noise state discipline, certificate expiry, counter
// exhaustion, crypto error wrapping, credential normalization gaps, and
// protobuf wire discipline. Every test here fails against the pre-fix
// code unless its name says "characterization" (those pin behaviour that
// was already correct so a future refactor cannot silently lose it).

import assert from 'node:assert/strict'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import {
	FrameReassembler,
	NoiseInitiator,
	NoiseResponder,
	ProtoWriter,
	STREAM_HEADER,
	TransportCipher,
	aesGcmDecrypt,
	aesGcmEncrypt,
	counterIv,
	decodeCertificateDetails,
	decodeClientPayload,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	hkdfSha256,
	normalizeCredentials,
	readProtoFields,
	verifyCertChain,
	x25519SharedSecret
} from '../dist/esm/kernel/session/index.js'
import { ReconnectTimer, WsTransport, backoffDelay } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const isSessionError = (code) => (err) => err.name === 'SessionError' && err.code === code
const isTransportError = (code) => (err) => err.name === 'TransportError' && (code === undefined || err.code === code)

const waitFor = async (predicate, timeoutMs = 3000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(10)
	}

	throw new Error('waitFor timed out')
}

const startRawServer = async (onConnection, port = 0) => {
	const wss = new WebSocketServer({ port, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	if (onConnection) {
		wss.on('connection', onConnection)
	}

	return {
		wss,
		url: `ws://127.0.0.1:${wss.address().port}`,
		port: wss.address().port,
		async close() {
			for (const client of wss.clients) {
				client.terminate()
			}

			await new Promise((resolve) => wss.close(resolve))
		}
	}
}

// ---- transport.ts: backoff + reconnect timer ------------------------------

test('backoffDelay sanitizes hostile options and extreme attempts', () => {
	assert.equal(backoffDelay(1, { baseMs: NaN }), 2000)
	assert.equal(backoffDelay(1, { baseMs: -5 }), 2000)
	assert.equal(backoffDelay(1, { baseMs: 0 }), 2000)
	assert.equal(backoffDelay(2, { factor: 0 }), 4000)
	assert.equal(backoffDelay(2, { factor: NaN }), 4000)
	assert.equal(backoffDelay(2, { factor: 0.5 }), 4000)
	assert.equal(backoffDelay(1, { maxMs: NaN }), 2000)
	assert.equal(backoffDelay(1, { maxMs: -1 }), 2000)
	assert.equal(backoffDelay(100_000, {}), 60_000)
	assert.equal(backoffDelay(1e308, {}), 60_000)
	assert.equal(backoffDelay(NaN, { baseMs: NaN }), 1000)
	assert.equal(backoffDelay(-3, {}), 1000)
	assert.equal(backoffDelay(0, {}), 1000)
	assert.equal(backoffDelay(3, { baseMs: 100, factor: 3, maxMs: 1000 }), 1000)
})

test('ReconnectTimer survives a throwing callback and can schedule again', async () => {
	let calls = 0
	const timer = new ReconnectTimer({ baseMs: 5, factor: 1, maxMs: 5 }, () => {
		calls += 1
		if (calls === 1) {
			throw new Error('callback boom')
		}
	})
	timer.schedule()
	await sleep(50)
	assert.equal(calls, 1)
	assert.equal(timer.pending, false)
	timer.schedule()
	await sleep(50)
	assert.equal(calls, 2)
	timer.stop()
})

test('ReconnectTimer schedule after stop never fires until reset re-arms it', async () => {
	let calls = 0
	const timer = new ReconnectTimer({ baseMs: 5, factor: 1, maxMs: 5 }, () => {
		calls += 1
	})
	timer.schedule()
	timer.stop()
	assert.equal(timer.schedule(), 0)
	await sleep(50)
	assert.equal(calls, 0)
	timer.reset()
	assert.equal(timer.attempts, 0)
	timer.schedule()
	await sleep(50)
	assert.equal(calls, 1)
	timer.stop()
})

// ---- ws-transport.ts -------------------------------------------------------

test('WsTransport rejects an invalid URL with a TransportError, not a raw SyntaxError', () => {
	// HB-982 addendum 86: an unparseable url is refused at
	// construction with the bad-options verdict.
	assert.throws(() => new WsTransport({ url: '::not a url::' }), isTransportError('transport/bad-options'))
})

test('WsTransport connects despite a non-positive connect timeout option', async () => {
	// fix2068 (batch 3.1.4): a present numeric option must be
	// finite, so NaN now refuses bad-options at construction;
	// range sanitisation is exercised with 0 (default applies).
	const rig = await startRawServer()
	try {
		assert.throws(() => new WsTransport({ url: rig.url, connectTimeoutMs: NaN }), isTransportError('transport/bad-options'))
		const transport = new WsTransport({ url: rig.url, connectTimeoutMs: 0 })
		await transport.connect()
		assert.equal(transport.state, 'open')
		await transport.close()
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('WsTransport sends no keepalive pings for a zero keepalive interval', async () => {
	// fix2068 (batch 3.1.4): NaN keepAliveMs now refuses
	// bad-options at construction instead of silently
	// disabling ping; the no-ping behaviour is pinned with 0.
	let pings = 0
	const rig = await startRawServer((socket) => {
		socket.on('ping', () => {
			pings += 1
		})
	})
	try {
		assert.throws(() => new WsTransport({ url: rig.url, keepAliveMs: NaN }), isTransportError('transport/bad-options'))
		const transport = new WsTransport({ url: rig.url, keepAliveMs: 0 })
		await transport.connect()
		await sleep(150)
		assert.equal(pings, 0)
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('a throwing data handler does not break other handlers or the transport', async () => {
	const rig = await startRawServer((socket) => {
		socket.send(Buffer.from('one'))
		setTimeout(() => socket.send(Buffer.from('two')), 30)
	})
	try {
		const transport = new WsTransport({ url: rig.url })
		const received = []
		transport.onData(() => {
			throw new Error('data handler boom')
		})
		transport.onData((data) => received.push(Buffer.from(data).toString('utf8')))
		await transport.connect()
		await waitFor(() => received.length === 2)
		assert.deepEqual(received, ['one', 'two'])
		assert.equal(transport.state, 'open')
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('a throwing close handler does not break other close handlers', async () => {
	let serverSocket
	const rig = await startRawServer((socket) => {
		serverSocket = socket
	})
	try {
		const transport = new WsTransport({ url: rig.url })
		const infos = []
		transport.onClose(() => {
			throw new Error('close handler boom')
		})
		transport.onClose((info) => infos.push(info))
		await transport.connect()
		serverSocket.terminate()
		await waitFor(() => infos.length === 1)
		assert.equal(infos[0].unexpected, true)
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('a post-open socket error reaches onError as a TransportError', async () => {
	let serverSocket
	const rig = await startRawServer((socket) => {
		serverSocket = socket
	})
	try {
		const transport = new WsTransport({ url: rig.url })
		const errors = []
		transport.onError((err) => errors.push(err))
		await transport.connect()
		// A frame with RSV1 set is a protocol error on the client socket.
		serverSocket._socket.write(Buffer.from([0xc1, 0x00]))
		await waitFor(() => errors.length >= 1)
		assert.equal(errors[0].name, 'TransportError')
		assert.equal(errors[0].code, 'transport/socket-error')
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('dispose during connect rejects the pending connect promise', async () => {
	const rig = await startRawServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		const pending = transport.connect()
		transport.dispose()
		await assert.rejects(pending, isTransportError())
		assert.equal(transport.handlerCount, 0)
	} finally {
		await rig.close()
	}
})

test('connect during closing rejects with bad-state', async () => {
	let serverSocket
	const rig = await startRawServer((socket) => {
		serverSocket = socket
	})
	try {
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		serverSocket._socket.pause() // the server never answers the close frame
		const closing = transport.close()
		assert.equal(transport.state, 'closing')
		await assert.rejects(() => transport.connect(), isTransportError('transport/bad-state'))
		await closing
		assert.equal(transport.state, 'closed')
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('close is idempotent under concurrency and dispose is terminal (characterization)', async () => {
	const rig = await startRawServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		transport.onData(() => {})
		await transport.connect()
		await Promise.all([transport.close(), transport.close(), transport.close()])
		assert.equal(transport.state, 'closed')
		await transport.close()
		transport.dispose()
		transport.dispose()
		assert.equal(transport.handlerCount, 0)
	} finally {
		await rig.close()
	}
})

test('reconnect retries after a failed connect attempt, not only after an open drop', async () => {
	const probe = await startRawServer()
	const port = probe.port
	await probe.close()
	const transport = new WsTransport({ url: `ws://127.0.0.1:${port}`, reconnect: { baseMs: 25, factor: 1, maxMs: 25 } })
	await assert.rejects(() => transport.connect(), isTransportError())
	const rig = await startRawServer(undefined, port)
	try {
		await waitFor(() => transport.state === 'open', 5000)
	} finally {
		transport.dispose()
		await rig.close()
	}
})

// ---- noise.ts: certificate expiry ------------------------------------------

const FAR_FUTURE = 4_102_444_800 // 2100-01-01

const buildChain = ({ leafExpires = FAR_FUTURE, intermediateExpires = FAR_FUTURE } = {}) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: intermediateExpires,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: leafExpires,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { chain: { leaf, intermediate }, rootPair, serverIdentity }
}

test('verifyCertChain rejects an expired leaf certificate', () => {
	const { chain, rootPair } = buildChain({ leafExpires: 1000 })
	assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0), isSessionError('session/cert-expired'))
})

test('verifyCertChain rejects an expired intermediate certificate', () => {
	const { chain, rootPair } = buildChain({ intermediateExpires: 1000 })
	assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0), isSessionError('session/cert-expired'))
})

test('verifyCertChain honours the injected verification clock', () => {
	const { chain, rootPair, serverIdentity } = buildChain({ leafExpires: 2000, intermediateExpires: 2000 })
	assert.throws(() => verifyCertChain(chain, rootPair.publicKey, 0, 3000), isSessionError('session/cert-expired'))
	const key = verifyCertChain(chain, rootPair.publicKey, 0, 1000)
	assert.deepEqual(key, Buffer.from(serverIdentity.publicKey))
})

// ---- noise.ts: transport cipher counter exhaustion -------------------------

test('TransportCipher refuses to wrap the send counter', () => {
	const cipher = new TransportCipher(Buffer.alloc(32, 1), Buffer.alloc(32, 2), { send: 0xffffffff })
	cipher.encrypt(Buffer.from('last frame'))
	assert.throws(() => cipher.encrypt(Buffer.from('overflow')), isSessionError('session/counter-exhausted'))
})

test('TransportCipher refuses to wrap the receive counter', () => {
	const sendKey = Buffer.alloc(32, 3)
	const recvKey = Buffer.alloc(32, 4)
	const sender = new TransportCipher(sendKey, recvKey, { send: 0xffffffff })
	const wire = sender.encrypt(Buffer.from('final frame'))
	const receiver = new TransportCipher(recvKey, sendKey, { receive: 0xffffffff })
	assert.deepEqual(receiver.decrypt(wire), Buffer.from('final frame'))
	assert.throws(() => receiver.decrypt(wire), isSessionError('session/counter-exhausted'))
})

test('TransportCipher rejects an out-of-range initial counter', () => {
	assert.throws(
		() => new TransportCipher(Buffer.alloc(32), Buffer.alloc(32), { send: -1 }),
		isSessionError('session/bad-counter')
	)
	assert.throws(
		() => new TransportCipher(Buffer.alloc(32), Buffer.alloc(32), { receive: 2 ** 32 }),
		isSessionError('session/bad-counter')
	)
})

// ---- noise.ts: handshake state discipline ----------------------------------

const makeHandshakePair = () => {
	const { chain, rootPair, serverIdentity } = buildChain({})
	const responder = new NoiseResponder({ identity: serverIdentity, prologue: STREAM_HEADER, certChain: chain })
	const initiator = new NoiseInitiator({
		identity: generateX25519KeyPair(),
		prologue: STREAM_HEADER,
		clientPayload: { username: 7, passive: true },
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0
	})
	return { initiator, responder }
}

test('NoiseInitiator rejects transport() and repeated flights out of order', () => {
	const { initiator } = makeHandshakePair()
	assert.throws(() => initiator.transport(), isSessionError('session/handshake-state'))
	assert.throws(() => initiator.acceptServerHello(new Uint8Array([0])), isSessionError('session/handshake-state'))
	initiator.clientHello()
	assert.throws(() => initiator.clientHello(), isSessionError('session/handshake-state'))
	assert.throws(() => initiator.transport(), isSessionError('session/handshake-state'))
})

test('NoiseInitiator rejects a second acceptServerHello and a second transport()', () => {
	const { initiator, responder } = makeHandshakePair()
	const serverHello = responder.acceptClientHello(initiator.clientHello())
	const finish = initiator.acceptServerHello(serverHello)
	assert.ok(finish.length > 0)
	assert.throws(() => initiator.acceptServerHello(serverHello), isSessionError('session/handshake-state'))
	const cipher = initiator.transport()
	assert.ok(cipher instanceof TransportCipher)
	assert.throws(() => initiator.transport(), isSessionError('session/handshake-state'))
})

test('NoiseResponder rejects out-of-order and repeated flights', () => {
	const { initiator, responder } = makeHandshakePair()
	assert.throws(() => responder.transport(), isSessionError('session/handshake-state'))
	assert.throws(() => responder.acceptClientFinish(new Uint8Array([0])), isSessionError('session/handshake-state'))
	const hello = initiator.clientHello()
	const serverHello = responder.acceptClientHello(hello)
	assert.throws(() => responder.acceptClientHello(hello), isSessionError('session/handshake-state'))
	const finish = initiator.acceptServerHello(serverHello)
	const { clientIdentity } = responder.acceptClientFinish(finish)
	assert.equal(clientIdentity.length, 32)
	assert.throws(() => responder.acceptClientFinish(finish), isSessionError('session/handshake-state'))
	responder.transport()
	assert.throws(() => responder.transport(), isSessionError('session/handshake-state'))
})

// ---- noise.ts: frame reassembler (characterization) ------------------------

test('FrameReassembler reassembles a header split across chunks and skips zero headers (characterization)', () => {
	const framed = frameMessage(Buffer.from('abc'))
	const reassembler = new FrameReassembler()
	assert.deepEqual(reassembler.push(framed.subarray(0, 1)), [])
	assert.deepEqual(reassembler.push(framed.subarray(1, 2)), [])
	const frames = reassembler.push(framed.subarray(2))
	assert.equal(frames.length, 1)
	assert.deepEqual(Buffer.from(frames[0]), Buffer.from('abc'))

	const skipping = new FrameReassembler()
	assert.deepEqual(skipping.push(Uint8Array.of(0, 0, 0)), [])
	assert.equal(skipping.bufferedBytes, 0)
	const after = skipping.push(framed)
	assert.equal(after.length, 1)
})

test('FrameReassembler pending bytes stay bounded by the declared frame size (characterization)', () => {
	const reassembler = new FrameReassembler()
	reassembler.push(Uint8Array.of(0x00, 0x04, 0x00)) // declares a 1024-byte frame
	reassembler.push(Buffer.alloc(500, 1))
	assert.equal(reassembler.bufferedBytes, 503)
	assert.ok(reassembler.bufferedBytes <= 1024 + 3)
})

test('fix: FrameReassembler drops an oversize header instead of retaining it (HB-515)', () => {
	const reassembler = new FrameReassembler()
	for (let i = 0; i < 3; i++) {
		assert.throws(() => reassembler.push(Uint8Array.of(0xff, 0xff, 0xff)), isSessionError('session/frame-too-large'))
		assert.equal(reassembler.bufferedBytes, 0, 'the bad header must not accumulate in pending')
	}

	// A good frame still flows afterwards on the same reassembler.
	const good = frameMessage(Uint8Array.of(1, 2, 3))
	const frames = reassembler.push(good)
	assert.equal(frames.length, 1)
	assert.deepEqual([...frames[0]], [1, 2, 3])
	assert.equal(reassembler.bufferedBytes, 0)
})

test('FrameReassembler rejects an oversize header as a fatal SessionError (characterization)', () => {
	assert.throws(
		() => new FrameReassembler().push(Uint8Array.of(0xff, 0xff, 0xff)),
		(err) => isSessionError('session/frame-too-large')(err) && err.context?.fatal === true
	)
})

// ---- crypto.ts --------------------------------------------------------------

test('counterIv rejects counters outside the unsigned 32-bit range', () => {
	for (const bad of [-1, 2 ** 32, 1.5, NaN, Infinity]) {
		assert.throws(() => counterIv(bad), isSessionError('session/bad-counter'))
	}

	assert.equal(counterIv(0).length, 12)
	assert.equal(counterIv(0xffffffff).readUInt32BE(8), 0xffffffff)
	assert.equal(counterIv(7).readUInt32BE(8), 7)
})

test('AES-GCM wrappers reject bad key/IV lengths as SessionError, never raw crypto errors', () => {
	assert.throws(() => aesGcmEncrypt(Buffer.alloc(16), Buffer.alloc(12), Buffer.from('x')), isSessionError('session/bad-cipher-key'))
	assert.throws(() => aesGcmEncrypt(Buffer.alloc(32), Buffer.alloc(8), Buffer.from('x')), isSessionError('session/bad-cipher-iv'))
	assert.throws(() => aesGcmDecrypt(Buffer.alloc(16), Buffer.alloc(12), Buffer.alloc(32)), isSessionError('session/bad-cipher-key'))
	assert.throws(() => aesGcmDecrypt(Buffer.alloc(32), Buffer.alloc(8), Buffer.alloc(32)), isSessionError('session/bad-cipher-iv'))

	const key = Buffer.alloc(32, 9)
	const ciphertext = aesGcmEncrypt(key, counterIv(0), Buffer.from('hello'))
	assert.deepEqual(aesGcmDecrypt(key, counterIv(0), ciphertext), Buffer.from('hello'))
	const tampered = Buffer.from(ciphertext)
	tampered[tampered.length - 1] ^= 1
	assert.throws(() => aesGcmDecrypt(key, counterIv(0), tampered), isSessionError('session/gcm-auth-failed'))
})

test('hkdfSha256 rejects out-of-range output lengths as SessionError', () => {
	for (const bad of [0, -1, 8161, NaN, 2.5]) {
		assert.throws(() => hkdfSha256(Buffer.alloc(32, 1), Buffer.alloc(32), Buffer.alloc(0), bad), isSessionError('session/bad-hkdf-length'))
	}

	assert.equal(hkdfSha256(Buffer.alloc(32, 1), Buffer.alloc(32), Buffer.alloc(0), 64).length, 64)
})

test('x25519SharedSecret wraps a low-order peer key failure in SessionError', () => {
	assert.throws(() => x25519SharedSecret(generateX25519KeyPair(), Buffer.alloc(32)), isSessionError('session/dh-failed'))
	const a = generateX25519KeyPair()
	const b = generateX25519KeyPair()
	assert.deepEqual(x25519SharedSecret(a, b.publicKey), x25519SharedSecret(b, a.publicKey))
})

// ---- creds.ts ---------------------------------------------------------------

// HB-795 addendum 24: identity and noise must be different,
// consistent pairs — the shared fill pair is refused before
// the verdicts under test.
const identityPair = generateX25519KeyPair()
const noisePair = generateX25519KeyPair()
const pairRaw = (pair) => ({
	public: Buffer.from(pair.publicKey).toString('base64'),
	private: Buffer.from(pair.privateKey).toString('base64')
})
const baseRawCreds = () => ({
	identityKey: pairRaw(identityPair),
	noiseKey: pairRaw(noisePair),
	registrationId: 1
})

test('normalizeCredentials rejects a non-string me.name', () => {
	assert.throws(
		() => normalizeCredentials({ ...baseRawCreds(), me: { id: '6212345@s.whatsapp.net', name: 42 } }),
		isSessionError('session/bad-credentials')
	)
	const ok = normalizeCredentials({ ...baseRawCreds(), me: { id: '6212345@s.whatsapp.net', name: 'Aunu' } })
	assert.equal(ok.me?.name, 'Aunu')
})

test('normalizeCredentials rejects oversize accountDetails', () => {
	assert.throws(
		() => normalizeCredentials({ ...baseRawCreds(), accountDetails: new Uint8Array(1024 * 1024 + 1) }),
		isSessionError('session/bad-credentials')
	)
	const ok = normalizeCredentials({ ...baseRawCreds(), accountDetails: new Uint8Array(64) })
	assert.equal(ok.accountDetails?.length, 64)
})

test('normalizeCredentials rejects missing key-pair fields and bad advSecretKey as SessionError (characterization)', () => {
	assert.throws(
		() => normalizeCredentials({ ...baseRawCreds(), identityKey: { public: pairRaw(identityPair).public } }),
		(err) => err.name === 'SessionError'
	)
	assert.throws(
		() => normalizeCredentials({ ...baseRawCreds(), advSecretKey: 42 }),
		(err) => err.name === 'SessionError'
	)
})

// ---- proto.ts ---------------------------------------------------------------

test('readProtoFields rejects a field number above the protobuf maximum', () => {
	// Tag varint for field 2^29 with wire type 0, followed by a value varint.
	const data = Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x10, 0x01)
	assert.throws(() => readProtoFields(data), isSessionError('session/bad-protobuf'))
})

test('readProtoFields rejects unsupported wire types and truncated varints (characterization)', () => {
	assert.throws(() => readProtoFields(Uint8Array.of(0x0b, 0x00)), isSessionError('session/bad-protobuf'))
	assert.throws(() => readProtoFields(Uint8Array.of(0x08, 0x80)), isSessionError('session/bad-protobuf'))
	assert.throws(() => readProtoFields(Uint8Array.of(0x80)), isSessionError('session/bad-protobuf'))
})

test('readProtoFields rejects a huge declared length (characterization)', () => {
	// Field 1, wire type 2; the length varint declares 2^60 bytes.
	const data = Uint8Array.of(0x0a, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10, 0x01)
	assert.throws(() => readProtoFields(data), isSessionError('session/bad-protobuf'))
})

test('ProtoWriter.bytesField rejects an oversize field', () => {
	assert.throws(
		() => new ProtoWriter().bytesField(1, new Uint8Array(10 * 1024 * 1024 + 1)),
		isSessionError('session/bad-protobuf-value')
	)
})

test('fix: ProtoWriter.varint rejects non-finite, non-integer, and out-of-range values with a structured SessionError (HB-513)', () => {
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, -0.5]) {
		assert.throws(() => new ProtoWriter().varint(bad), isSessionError('session/bad-protobuf-value'))
	}

	// A non-safe integer would round silently through BigInt(value).
	assert.throws(() => new ProtoWriter().varint(2 ** 53 + 1), isSessionError('session/bad-protobuf-value'))
	assert.throws(() => new ProtoWriter().varint(2n ** 64n), isSessionError('session/bad-protobuf-value'))
	assert.throws(() => new ProtoWriter().varint(-1n), isSessionError('session/bad-protobuf-value'))
	// Controls: the largest safe integer and the largest uint64 still encode.
	assert.equal(new ProtoWriter().varint(Number.MAX_SAFE_INTEGER).finish().length, 8)
	assert.equal(new ProtoWriter().varint(2n ** 64n - 1n).finish().length, 10)
	assert.deepEqual([...new ProtoWriter().varint(300).finish()], [0xac, 0x02])
})

test('fix: ProtoWriter rejects out-of-range field numbers instead of wrapping the tag (HB-513)', () => {
	assert.throws(() => new ProtoWriter().varintField(0, 1), isSessionError('session/bad-protobuf-value'))
	assert.throws(() => new ProtoWriter().varintField(1.5, 1), isSessionError('session/bad-protobuf-value'))
	assert.throws(() => new ProtoWriter().varintField(0x20000000, 1), isSessionError('session/bad-protobuf-value'))
	// The largest legal field number (2^29 - 1) encodes and reads back;
	// the old bit-shift tag wrapped it into a negative varint.
	const bytes = new ProtoWriter().varintField(0x1fffffff, 1).finish()
	assert.equal(readProtoFields(bytes)[0]?.field, 0x1fffffff)
	assert.equal(readProtoFields(bytes)[0]?.varint, 1n)
})

test('fix: encodeCertificateDetails with a NaN serial throws a structured SessionError, never a raw RangeError (HB-513)', () => {
	assert.throws(
		() =>
			encodeCertificateDetails({
				serial: Number.NaN,
				notAfter: FAR_FUTURE,
				key: Buffer.alloc(32)
			}),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-protobuf-value'
	)
	assert.throws(
		() =>
			encodeCertificateDetails({
				serial: 1.5,
				notAfter: FAR_FUTURE,
				key: Buffer.alloc(32)
			}),
		isSessionError('session/bad-protobuf-value')
	)
})

test('decodeClientPayload rejects a field carrying the wrong wire type', () => {
	// username (field 1) sent length-delimited instead of as a varint.
	assert.throws(() => decodeClientPayload(Uint8Array.of(0x0a, 0x01, 0x07)), isSessionError('session/bad-client-payload'))
	const good = new ProtoWriter().varintField(1, 42).finish()
	assert.equal(decodeClientPayload(good).username, 42)
})

test('decodeCertificateDetails rejects a field carrying the wrong wire type', () => {
	const good = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: Buffer.alloc(32),
		issuerSerial: 0
	})
	assert.equal(decodeCertificateDetails(good).issuerSerial, 0)
	// issuerSerial (field 2, HB-1020 wire layout) repeated as a length-delimited field.
	const wrongWire = new ProtoWriter().bytesField(2, Uint8Array.of(0)).finish()
	const merged = Buffer.concat([Buffer.from(good), Buffer.from(wrongWire)])
	assert.throws(() => decodeCertificateDetails(merged), isSessionError('session/bad-certificate'))
})
