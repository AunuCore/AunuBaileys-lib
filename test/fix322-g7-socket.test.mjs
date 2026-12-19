// fix322-g7-socket.test.mjs — batch 3.0.22 group G7 (socket/codec/misc).
// - Item 3 (HB-527 add. 4): FrameReassembler.reset() left a parked
//   expiry error in place, so the first frame after a post-expiry
//   reset threw the stale timeout and was dropped.
// - Item 4 (HB-1004 add. 193): raw escapes in the socket/pairing
//   region — crypto shadow-length reads (bytesToBigIntLE, the GCM
//   AAD gate), String() renders in hkdf/counter refusals,
//   ProtoWriter.bytesField's shadowable length writing a corrupt
//   length prefix, and verifyCertChain's Buffer.from over a
//   Proxy-wrapped view. The query() facet lives in
//   src/client/client.ts and is HELD for that file's owner.
// - Item 50 (HB-752 add. 2): a present-but-empty/non-string
//   presence type collapsed into the absent-type default and
//   fabricated an 'available' emit.
// - Item 70 (HB-1018 add. 91): WsTransport error messages echoed
//   the configured URL verbatim, credentials included.
// - Item 72 (HB-974 add. 35): the SessionWatchdog clock accepted
//   any finite reading, so an out-of-domain stamp faked a deaf
//   report or silenced the watchdog forever.

import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import {
	FrameReassembler,
	ProtoWriter,
	aesGcmDecrypt,
	aesGcmEncrypt,
	counterIv,
	generateX25519KeyPair,
	hkdfSha256,
	readProtoFields,
	verifyCertChain,
	xeddsaSign,
	xeddsaVerify
} from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { PresenceService, SessionWatchdogService } from '../dist/esm/services/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'length', { value: claimed })
	return bytes
}

const isStructured = (err) => err && typeof err.code === 'string'

// ---- Item 3: HB-527 add. 4 -------------------------------------------------

test('HB-527 add. 4: reset() clears a parked expiry error; the next frame is delivered', async () => {
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 30 })
	assert.deepEqual(reassembler.push(Uint8Array.of(0, 0, 10, 1)), [])
	await sleep(90)
	assert.equal(reassembler.bufferedBytes, 0)
	reassembler.reset()
	const frames = reassembler.push(Uint8Array.of(0, 0, 3, 9, 8, 7))
	assert.equal(frames.length, 1)
	assert.deepEqual([...frames[0]], [9, 8, 7])
	reassembler.dispose()
})

test('HB-527 add. 4 control: without reset the parked expiry still surfaces once', async () => {
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 30 })
	assert.deepEqual(reassembler.push(Uint8Array.of(0, 0, 10, 1)), [])
	await sleep(90)
	assert.throws(
		() => reassembler.push(Uint8Array.of(0, 0, 3, 9, 8, 7)),
		(err) => isStructured(err) && err.code === 'session/frame-reassembly-timeout'
	)
	const frames = reassembler.push(Uint8Array.of(0, 0, 3, 9, 8, 7))
	// HB-527 addendum 5 (fix1432): the chunk that surfaced the
	// parked expiry is retained, so this push delivers its frame
	// plus the new chunk's frame.
	assert.equal(frames.length, 2)
	assert.deepEqual([...frames[0]], [9, 8, 7])
	assert.deepEqual([...frames[1]], [9, 8, 7])
	reassembler.dispose()
})

// ---- Item 4: HB-1004 add. 193 ------------------------------------------------

test('HB-1004 add. 193: xeddsaVerify measures shadow-length views intrinsically', () => {
	const pair = generateX25519KeyPair()
	const message = new TextEncoder().encode('g7-probe')
	const signature = xeddsaSign(pair, message)
	assert.equal(xeddsaVerify(pair.publicKey, message, signature), true)
	const shadowedKey = shadowLength(new Uint8Array(pair.publicKey), 100)
	assert.equal(xeddsaVerify(shadowedKey, message, signature), true)
	const shadowedSignature = shadowLength(new Uint8Array(signature), 100)
	assert.equal(xeddsaVerify(pair.publicKey, message, shadowedSignature), true)
})

test('HB-1004 add. 193: a shadow-length-0 AAD still authenticates in both directions', () => {
	const key = new Uint8Array(32).fill(7)
	const iv = new Uint8Array(12).fill(3)
	const plaintext = new TextEncoder().encode('aad-probe')
	const aad = Uint8Array.of(1, 2, 3)
	// Encrypt with a shadowed AAD: the real bytes must reach setAAD.
	const sealed = aesGcmEncrypt(key, iv, plaintext, shadowLength(Uint8Array.of(1, 2, 3), 0))
	assert.deepEqual([...aesGcmDecrypt(key, iv, sealed, aad)], [...plaintext])
	// Decrypt with a shadowed AAD: same requirement on the open path.
	const sealedPlain = aesGcmEncrypt(key, iv, plaintext, aad)
	assert.deepEqual([...aesGcmDecrypt(key, iv, sealedPlain, shadowLength(Uint8Array.of(1, 2, 3), 0))], [...plaintext])
	// An unmeasurable AAD refuses structured instead of skipping.
	assert.throws(
		() => aesGcmEncrypt(key, iv, plaintext, new Proxy(new Uint8Array(3), {})),
		(err) => isStructured(err) && err.code === 'session/bad-cipher-aad'
	)
})

test('HB-1004 add. 193: hkdf/counter refusals survive a throwing toString', () => {
	const evil = {
		toString() {
			throw new Error('boom-render')
		}
	}
	assert.throws(
		() => hkdfSha256(new Uint8Array(32), new Uint8Array(32), new Uint8Array(4), evil),
		(err) => isStructured(err) && err.code === 'session/bad-hkdf-length' && !err.message.includes('boom-render')
	)
	assert.throws(
		() => counterIv(evil),
		(err) => isStructured(err) && err.code === 'session/bad-counter' && !err.message.includes('boom-render')
	)
})

test('HB-1004 add. 193: ProtoWriter.bytesField declares the intrinsic length', () => {
	const payload = shadowLength(Uint8Array.of(1, 2, 3, 4), 100)
	const encoded = new ProtoWriter().bytesField(1, payload).finish()
	assert.deepEqual([...encoded], [0x0a, 4, 1, 2, 3, 4])
	const fields = readProtoFields(encoded)
	assert.equal(fields.length, 1)
	assert.deepEqual([...fields[0].bytes], [1, 2, 3, 4])
	assert.throws(
		() => new ProtoWriter().bytesField(1, new Proxy(new Uint8Array(4), {})),
		(err) => isStructured(err) && err.code === 'session/bad-protobuf-value'
	)
})

test('HB-1004 add. 193: verifyCertChain refuses a Proxy-wrapped view structured', () => {
	const chain = {
		leaf: { details: new Proxy(new Uint8Array(10), {}), signature: new Uint8Array(64) },
		intermediate: { details: new Uint8Array(10), signature: new Uint8Array(64) }
	}
	assert.throws(
		() => verifyCertChain(chain, new Uint8Array(32), 0),
		(err) => isStructured(err) && err.code === 'session/bad-certificate'
	)
	const proxyRoot = {
		leaf: { details: new Uint8Array(10), signature: new Uint8Array(64) },
		intermediate: { details: new Uint8Array(10), signature: new Uint8Array(64) }
	}
	assert.throws(
		() => verifyCertChain(proxyRoot, new Proxy(new Uint8Array(32), {}), 0),
		(err) => isStructured(err) && err.code === 'session/bad-certificate'
	)
})

// ---- Item 50: HB-752 add. 2 --------------------------------------------------

const makePresenceHarness = () => {
	const handlers = new Map()
	const emitted = []
	const port = {
		onNode: (tag, handler) => {
			handlers.set(tag, handler)
			return () => {}
		},
		sendNode: () => {},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const bus = {
		emit: (event, payload) => emitted.push({ event, payload })
	}
	const service = new PresenceService(port, bus)
	service.start()
	return { service, handlers, emitted }
}

const presenceNode = (attrs) => ({ tag: 'presence', attrs: { from: '628222@s.whatsapp.net', ...attrs }, content: [] })

test('HB-752 add. 2: a present-but-empty or non-string presence type emits nothing', () => {
	const { service, handlers, emitted } = makePresenceHarness()
	const handle = handlers.get('presence')
	handle(presenceNode({ type: '' }))
	handle(presenceNode({ type: 42 }))
	handle(presenceNode({ type: null }))
	handle(presenceNode({ type: 'subscribe' }))
	assert.equal(emitted.length, 0)
	service.dispose()
})

test('HB-752 add. 2 controls: absent type still means available; stated types pass through', () => {
	const { service, handlers, emitted } = makePresenceHarness()
	const handle = handlers.get('presence')
	handle(presenceNode({}))
	handle(presenceNode({ type: 'unavailable' }))
	handle(presenceNode({ type: 'available' }))
	assert.equal(emitted.length, 3)
	const states = emitted.map((entry) => entry.payload.presences['628222@s.whatsapp.net'].lastKnownPresence)
	assert.deepEqual(states, ['available', 'unavailable', 'available'])
	service.dispose()
})

// ---- Item 70: HB-1018 add. 91 ------------------------------------------------

const closedPort = async () => {
	const server = createServer()
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const { port } = server.address()
	await new Promise((resolve) => server.close(resolve))
	return port
}

test('HB-1018 add. 91: connect-failed errors redact URL credentials and query tokens', async () => {
	const port = await closedPort()
	const transport = new WsTransport({
		url: `ws://g7user:g7pass@127.0.0.1:${port}/socket?token=g7token#frag`,
		reconnect: false
	})
	const errors = []
	transport.onError((err) => errors.push(err))
	const rejection = await transport.connect().then(
		() => undefined,
		(err) => err
	)
	assert.ok(rejection, 'connect to a closed port must reject')
	for (const err of [rejection, ...errors]) {
		assert.ok(!err.message.includes('g7pass'), `password leaked: ${err.message}`)
		assert.ok(!err.message.includes('g7token'), `token leaked: ${err.message}`)
		assert.ok(!err.message.includes('g7user'), `userinfo leaked: ${err.message}`)
		// Batch 3.0.25 amendment (HB-1018 add. 107, item 336):
		// the diagnostic URL is now protocol//host only — the
		// path is dropped too, so a token riding the path
		// cannot leak through an error message.
		assert.ok(err.message.includes(`ws://127.0.0.1:${port}`), `diagnostic URL missing: ${err.message}`)
		assert.ok(!err.message.includes('/socket'), `path leaked: ${err.message}`)
	}
	transport.dispose()
})

test('HB-1018 add. 91: the connection still uses the full credentialed URL', async () => {
	let seenUrl
	let seenAuth
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.once('listening', resolve))
	wss.on('connection', (_socket, req) => {
		seenUrl = req.url
		seenAuth = req.headers.authorization
	})
	const { port } = wss.address()
	const transport = new WsTransport({
		url: `ws://g7user:g7pass@127.0.0.1:${port}/socket?token=g7token`,
		partialFrameTimeoutMs: 30,
		reconnect: false
	})
	const errors = []
	transport.onError((err) => errors.push(err))
	try {
		await transport.connect()
		assert.ok(seenUrl.includes('token=g7token'), `server must see the query token, saw ${seenUrl}`)
		assert.ok(seenAuth && seenAuth.startsWith('Basic '), 'server must see the userinfo credentials')
		transport.notePartialFramePending(true)
		await sleep(120)
		const partial = errors.find((err) => err.code === 'transport/partial-frame-timeout')
		assert.ok(partial, 'partial-frame-timeout must fire')
		assert.ok(!partial.message.includes('g7pass') && !partial.message.includes('g7token'), `partial-frame error leaked: ${partial.message}`)
		// Batch 3.0.25 amendment (HB-1018 add. 107, item 336):
		// protocol//host only in diagnostics; the path drops.
		assert.ok(partial.message.includes(`ws://127.0.0.1:${port}`))
		assert.ok(!partial.message.includes('/socket'))
	} finally {
		transport.dispose()
		await new Promise((resolve) => wss.close(resolve))
	}
})

// ---- Item 72: HB-974 add. 35 -------------------------------------------------

const makeWatchdog = (now) => {
	const emitted = []
	const bus = { emit: (event, payload) => emitted.push({ event, payload }) }
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, now })
	return { watchdog, emitted }
}

test('HB-974 add. 35: a far-past construction clock cannot fake a deaf report', () => {
	let reading = -5e12
	const { watchdog, emitted } = makeWatchdog(() => reading)
	reading = Date.now()
	assert.equal(watchdog.checkNow(), false)
	assert.equal(emitted.length, 0)
	const state = watchdog.getState()
	assert.ok(state.lastInboundAt >= 0 && state.lastInboundAt <= 4_102_444_800_000)
	assert.ok(state.quietForMs < 1000)
	watchdog.dispose()
})

test('HB-974 add. 35: a far-future construction clock cannot silence the watchdog', () => {
	let reading = 1e308
	const { watchdog, emitted } = makeWatchdog(() => reading)
	// The construction stamp degraded to the wall clock; a quiet
	// period past the threshold must still report.
	reading = Date.now() + 5000
	assert.equal(watchdog.checkNow(), true)
	assert.equal(emitted.length, 1)
	assert.equal(emitted[0].payload.state, 'deaf')
	watchdog.dispose()
})

test('HB-974 add. 35 controls: in-domain clocks keep their readings; fractional readings degrade', () => {
	let reading = 1_700_000_000_000
	const { watchdog, emitted } = makeWatchdog(() => reading)
	assert.equal(watchdog.getState().lastInboundAt, 1_700_000_000_000)
	reading = 1_700_000_000_500
	assert.equal(watchdog.checkNow(), false)
	reading = 1_700_000_001_500
	assert.equal(watchdog.checkNow(), true)
	assert.equal(emitted.length, 1)
	watchdog.dispose()
	const fractional = makeWatchdog(() => 1_700_000_000_000.5)
	const stamp = fractional.watchdog.getState().lastInboundAt
	assert.ok(Number.isSafeInteger(stamp) && stamp !== 1_700_000_000_000.5)
	fractional.watchdog.dispose()
})
