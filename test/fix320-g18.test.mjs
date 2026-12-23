// fix320-g18.test.mjs — batch 3.0.20 group G18 regression tests
// (run-2723): HB-1004 addendum 149, HB-795 addendum 28,
// HB-1018 addendum 78, HB-982 addendum 71. Every trial mirrors
// the run-2723 adjudication probe scenario (B/D/E/G series)
// and fails without its fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	NoiseInitiator,
	NoiseResponder,
	PairingCodeManager,
	STREAM_HEADER,
	TransportCipher,
	buildStreamIntro,
	classifyNodeError,
	extractPairingReference,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials,
	pairingRefsEqual,
	snapshotCredentials
} from '../dist/esm/kernel/session/index.js'
import { WsTransport, snapshotWsHeaders } from '../dist/esm/kernel/transport/ws-transport.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await tick(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content
})

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await tick(20)
		}
	}
}

const proxy32 = () => new Proxy(new Uint8Array(32), {})

const shadowed = (realLen, claim) => {
	const bytes = new Uint8Array(realLen)
	Object.defineProperty(bytes, 'length', { value: claim })
	return bytes
}

const throwingGetter = (target, key) =>
	Object.defineProperty(target, key, {
		enumerable: true,
		get() {
			throw new Error('boom')
		}
	})

// ---- HB-1004 add. 149: Proxy typed-array views -------------------------------

test('HB-1004 add. 149: frameMessage refuses a Proxy-wrapped payload structured', () => {
	assert.throws(() => frameMessage(proxy32()), hasCode('session/bad-frame'))
	assert.equal(frameMessage(new Uint8Array(32)).length, 35, 'control: a plain payload frames')
})

test('HB-1004 add. 149: TransportCipher refuses a Proxy-wrapped key structured', () => {
	assert.throws(() => new TransportCipher(proxy32(), new Uint8Array(32)), hasCode('session/bad-counter'))
	assert.throws(() => new TransportCipher(new Uint8Array(32), proxy32()), hasCode('session/bad-counter'))
	// Batch 3.1.1 amendment (fix1782): equal direction keys refuse.
	const cipher = new TransportCipher(new Uint8Array(32), new Uint8Array(32).fill(1))
	assert.throws(() => cipher.encrypt(proxy32()), hasCode('session/bad-frame'))
	assert.ok(cipher.encrypt(new Uint8Array([1, 2, 3])).length > 0, 'control: the failed encrypt consumed no nonce')
})

test('HB-1004 add. 149: FrameReassembler.push refuses a Proxy-wrapped chunk structured and stays usable', () => {
	const reassembler = new FrameReassembler()
	assert.throws(() => reassembler.push(proxy32()), hasCode('session/bad-frame'))
	const frames = reassembler.push(frameMessage(new Uint8Array([9, 8, 7])))
	assert.equal(frames.length, 1, 'control: a plain chunk still reassembles after the refusal')
	assert.deepEqual([...frames[0]], [9, 8, 7])
	reassembler.dispose()
})

test('HB-1004 add. 149: buildStreamIntro refuses Proxy-wrapped routing info structured', () => {
	assert.throws(() => buildStreamIntro(proxy32()), hasCode('session/bad-routing-info'))
	assert.deepEqual([...buildStreamIntro()], [...STREAM_HEADER], 'control: no routing info is the plain intro')
})

test('HB-1004 add. 149: pairingRefsEqual answers false for a Proxy-wrapped ref instead of throwing raw', () => {
	assert.equal(pairingRefsEqual(proxy32(), new Uint8Array(32)), false)
	assert.equal(pairingRefsEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true, 'control: plain equal refs compare equal')
})

// ---- HB-1004 add. 149: length-shadow key material ---------------------------

test('HB-1004 add. 149: NoiseInitiator refuses a length-shadowed identity at construction', () => {
	const pair = generateX25519KeyPair()
	assert.throws(
		() =>
			new NoiseInitiator({
				identity: { publicKey: shadowed(5, 32), privateKey: pair.privateKey },
				prologue: STREAM_HEADER,
				clientPayload: {}
			}),
		hasCode('session/bad-noise-options')
	)
	assert.throws(
		() =>
			new NoiseInitiator({
				identity: { publicKey: pair.publicKey, privateKey: shadowed(5, 32) },
				prologue: STREAM_HEADER,
				clientPayload: {}
			}),
		hasCode('session/bad-noise-options')
	)
	const initiator = new NoiseInitiator({ identity: pair, prologue: STREAM_HEADER, clientPayload: {} })
	assert.ok(initiator.clientHello().length > 0, 'control: a genuine identity constructs and flies')
})

test('HB-1004 add. 149: NoiseResponder refuses a length-shadowed identity at construction', () => {
	const pair = generateX25519KeyPair()
	assert.throws(
		() =>
			new NoiseResponder({
				identity: { publicKey: shadowed(5, 32), privateKey: pair.privateKey },
				prologue: STREAM_HEADER,
				certChain: {}
			}),
		hasCode('session/bad-noise-options')
	)
})

// ---- HB-1004 add. 149: throwing host getters ---------------------------------

test('HB-1004 add. 149: FrameReassembler refuses throwing options getters structured', () => {
	assert.throws(() => new FrameReassembler(throwingGetter({}, 'partialFrameTimeoutMs')), hasCode('session/bad-frame-options'))
	assert.throws(() => new FrameReassembler(throwingGetter({}, 'onPartialFrameTimeout')), hasCode('session/bad-frame-options'))
	const reassembler = new FrameReassembler({ partialFrameTimeoutMs: 1000 })
	reassembler.dispose()
})

test('HB-1004 add. 149: NoiseResponder refuses throwing options getters structured', () => {
	assert.throws(
		() => new NoiseResponder(throwingGetter({ prologue: STREAM_HEADER, certChain: {} }, 'identity')),
		hasCode('session/bad-noise-options')
	)
	assert.throws(
		() => new NoiseResponder(throwingGetter({ prologue: STREAM_HEADER, certChain: {} }, 'certChain')),
		hasCode('session/bad-noise-options')
	)
	assert.throws(
		() => new NoiseResponder(throwingGetter({ prologue: STREAM_HEADER, certChain: {} }, 'prologue')),
		hasCode('session/bad-noise-options')
	)
})

test('HB-1004 add. 149: snapshotCredentials refuses throwing field getters structured', () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const good = () =>
		normalizeCredentials({
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 42
		})
	assert.equal(snapshotCredentials(good()).registrationId, 42, 'control: plain credentials snapshot')
	assert.throws(() => snapshotCredentials(throwingGetter(good(), 'identityKey')), hasCode('session/bad-credentials'))
	assert.throws(() => snapshotCredentials(throwingGetter(good(), 'me')), hasCode('session/bad-credentials'))
	assert.throws(() => snapshotCredentials(throwingGetter(good(), 'registrationId')), hasCode('session/bad-credentials'))
	const halfGetter = good()
	halfGetter.identityKey = throwingGetter({ privateKey: identity.privateKey }, 'publicKey')
	assert.throws(() => snapshotCredentials(halfGetter), hasCode('session/bad-credentials'))
})

test('HB-1004 add. 149: extractPairingReference and classifyNodeError survive a throwing content getter', () => {
	const evilNode = () => throwingGetter({ tag: 'iq' }, 'content')
	assert.equal(extractPairingReference(evilNode()), undefined)
	assert.equal(classifyNodeError(evilNode()), undefined, 'no readable error shape classifies as no error, per contract')
	const classified = classifyNodeError({ code: '429', retry_after: '2' })
	assert.ok(classified instanceof KernelError, 'control: a plain 429 still classifies structured')
	assert.equal(classified.retryAfterMs, 2000)
})

test('HB-1004 add. 149: handleLinkCodeNotification answers false for null and throwing-attrs nodes', () => {
	const manager = new PairingCodeManager({
		port: { query: async () => ({}), sendNode: () => {} },
		host: { getCreds: () => undefined, setCreds: () => {}, saveCreds: async () => {}, isRegistered: () => false }
	})
	assert.equal(manager.handleLinkCodeNotification(null), false)
	assert.equal(manager.handleLinkCodeNotification(undefined), false)
	assert.equal(manager.handleLinkCodeNotification(throwingGetter({ tag: 'notification' }, 'attrs')), false)
	assert.equal(manager.handleLinkCodeNotification({ tag: 'notification', attrs: {}, content: [] }), false, 'control: a plain non-match answers false')
})

test('HB-1004 add. 149: snapshotWsHeaders refuses a throwing value getter structured', () => {
	assert.throws(() => snapshotWsHeaders(throwingGetter({}, 'x-a')), hasCode('transport/bad-options'))
	assert.deepEqual(snapshotWsHeaders({ 'x-a': 'v' }), { 'x-a': 'v' }, 'control: plain headers snapshot')
})

// ---- HB-795 add. 28: emitted QR ref re-queued by a duplicate pair-device ----

const qrRigClient = async (qrTimeoutMs = 60) => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs,
		reconnect: { enabled: false }
	})
	const refs = []
	client.events.on('qr', (payload) => refs.push(payload.value.split('#')[1].split(',')[0]))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return { rig, client, refs }
}

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [
		{
			tag: 'pair-device',
			attrs: {},
			content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') }))
		}
	]
})

test('HB-795 add. 28: a duplicate pair-device never re-emits an already-emitted QR ref', async () => {
	const { rig, client, refs } = await qrRigClient()
	try {
		await pushNode(rig, pairDeviceStanza('pd1', ['refA', 'refB']))
		await waitFor(() => refs.length >= 1, 'first QR')
		assert.equal(refs[0], 'refA')
		await pushNode(rig, pairDeviceStanza('pd2', ['refA']))
		await waitFor(() => refs.length >= 2, 'second QR')
		await tick(400)
		assert.deepEqual(refs, ['refA', 'refB'], 'the stale refA must not emit a second time')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-795 add. 28 control: a fresh ref arriving after emission still emits, queued duplicates stay deduped', async () => {
	const { rig, client, refs } = await qrRigClient()
	try {
		await pushNode(rig, pairDeviceStanza('pd1', ['refA', 'refA']))
		await waitFor(() => refs.length >= 1, 'first QR')
		await pushNode(rig, pairDeviceStanza('pd2', ['refC']))
		await waitFor(() => refs.length >= 2, 'second QR')
		await tick(300)
		assert.deepEqual(refs, ['refA', 'refC'])
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-1018 add. 78: query id lone surrogate --------------------------------

const registeredClient = async () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})
	await client.connect()
	return { rig, client }
}

const pingQuery = (id) => ({
	tag: 'iq',
	attrs: { id, to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
	content: [{ tag: 'ping', attrs: {} }]
})

test('HB-1018 add. 78: a query with a lone-surrogate supplied id resolves under a generated id', async () => {
	const { rig, client } = await registeredClient()
	try {
		const normal = await client.query(pingQuery('probe-ok-1'), 3000)
		assert.equal(normal.attrs.id, 'probe-ok-1', 'control: a well-formed supplied id is kept verbatim')
		const resolved = await client.query(pingQuery('probe-\ud800-1'), 3000)
		assert.ok(resolved.attrs.id.startsWith('v3q-'), `the stranded id must be regenerated, got ${resolved.attrs.id}`)
		assert.equal(resolved.attrs.id.isWellFormed(), true)
		const resolvedLow = await client.query(pingQuery('probe-\udc00-2'), 3000)
		assert.ok(resolvedLow.attrs.id.startsWith('v3q-'), 'a lone low surrogate regenerates the same way')
		const rigIds = rig.receivedNodes.filter((node) => node.tag === 'iq').map((node) => node.attrs?.id)
		assert.ok(!rigIds.some((id) => typeof id === 'string' && id.includes('\ufffd')), 'the mangled U+FFFD id must never reach the wire')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-982 add. 71: WS header token names + url scheme ----------------------

test('HB-982 add. 71: WsTransport refuses non-token header names at construction', () => {
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:9', headers: { 'Bad Name': 'x' } }), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:9', headers: { 'a:b': 'x' } }), hasCode('transport/bad-options'))
	assert.throws(() => snapshotWsHeaders({ 'Bad Name': 'x' }), hasCode('transport/bad-options'))
	const ok = new WsTransport({ url: 'ws://127.0.0.1:9', headers: { 'X-Custom_Header~1': 'v', Origin: 'https://example.test' } })
	assert.equal(ok.state, 'idle', 'control: token header names construct')
	ok.dispose()
})

test('HB-982 add. 71: WsTransport refuses a non-ws url scheme at construction', () => {
	assert.throws(() => new WsTransport({ url: 'http://127.0.0.1:9' }), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'https://127.0.0.1:9' }), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'ftp://127.0.0.1:9' }), hasCode('transport/bad-options'))
	const secure = new WsTransport({ url: 'wss://127.0.0.1:9' })
	assert.equal(secure.state, 'idle', 'control: wss: constructs')
	secure.dispose()
})

test('HB-982 add. 71 control: header values with control bytes still refuse; unparseable urls refuse at construction (add. 86)', () => {
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:9', headers: { 'x-a': 'a\nb' } }), hasCode('transport/bad-options'))
	// HB-982 addendum 86 supersedes the HB-572 connect-path
	// boundary: a url too broken to parse is bad-options at
	// construction, never a reconnect loop.
	assert.throws(() => new WsTransport({ url: '::bad' }), hasCode('transport/bad-options'))
})
