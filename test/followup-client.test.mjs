// Follow-up client-core regression tests (Fase 2): tracked sends and
// pending-send settlement (HB-526), transport liveness detection
// (HB-527), client pre-key replenishment (HB-528), creds-load retry
// (HB-532) and handshake early-frame failure (HB-535).
//
// The client rig mirrors test/client.test.mjs (FakeTransport + real
// NoiseResponder, fully offline); the transport tests use a real local
// WebSocket server from the `ws` package on 127.0.0.1.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (condition, timeoutMs = 3000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error('waitFor timed out')
}

// ---- client rig (pattern from test/client.test.mjs) -----------------------

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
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

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		// Script for stanza replies: return a node to reply, undefined for silence. Default echoes.
		script: (node) => node,
		// When true, one garbage encrypted frame is delivered in the same
		// chunk as the server hello (HB-535 probe pattern, run-1437).
		poisonEarly: false,
		// Tracked-send behaviour of the fake transport: undefined leaves
		// sendTracked absent (facade fallback), 'settle' writes through
		// send(), 'never-settle' returns a promise that never settles.
		tracked: undefined
	}
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({
			identity: rig.serverIdentity,
			prologue: STREAM_HEADER,
			certChain: rig.certChain
		})
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		if (rig.tracked === 'settle') {
			this.sendTracked = async (data) => {
				this.send(data)
			}
		} else if (rig.tracked === 'never-settle') {
			this.sendTracked = () => new Promise(() => {})
		}
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			assert.ok(STREAM_HEADER.every((b, i) => chunk[i] === b), 'first client bytes must start with the stream intro')
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					const hello = frameMessage(this.responder.acceptClientHello(frame))
					if (this.rig.poisonEarly) {
						const garbage = Uint8Array.from({ length: 48 }, (_, i) => (i * 37 + 11) & 0xff)
						const both = new Uint8Array(hello.length + 3 + garbage.length)
						both.set(hello, 0)
						both.set(frameMessage(garbage), hello.length)
						this.deliver(both)
					} else {
						this.deliver(hello)
					}

					continue
				}

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	async close() {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1006, reason: 'gone', unexpected: true })
		}
	}

	dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const makeClient = (rig, extra = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		reconnect: { enabled: false },
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
}

// ---- local WebSocket server rig (HB-526 / HB-527 transport level) ---------

const startWsServer = async (onConnection) => {
	const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	const sockets = new Set()
	server.on('connection', (ws) => {
		sockets.add(ws)
		ws.on('close', () => sockets.delete(ws))
		onConnection?.(ws)
	})
	await new Promise((resolve) => server.on('listening', resolve))
	return {
		url: `ws://127.0.0.1:${server.address().port}`,
		close: async () => {
			for (const ws of sockets) {
				ws.terminate()
			}

			await new Promise((resolve) => server.close(resolve))
		}
	}
}

// ---- HB-527: liveness detection in WsTransport ----------------------------

test('fix: WsTransport terminates a peer silent for more than 3 keepalive intervals (HB-527)', async () => {
	// The server socket is paused on arrival: it completes the upgrade
	// but never reads another byte, so client pings are never answered
	// with pongs — a silently dead peer (probe pattern, run-1430).
	const rig = await startWsServer((ws) => {
		ws._socket.pause()
	})
	const transport = new WsTransport({ url: rig.url, keepAliveMs: 100, connectTimeoutMs: 2000 })
	const closed = new Promise((resolve) => transport.onClose(resolve))
	try {
		await transport.connect()
		assert.equal(transport.state, 'open')
		const info = await Promise.race([closed, sleep(2000).then(() => null)])
		assert.ok(info, 'the transport must failure-close within ~3 silent intervals (2s bound)')
		assert.equal(info.unexpected, true)
		assert.equal(transport.state, 'closed')
	} finally {
		transport.dispose()
		await rig.close()
	}
})

test('control: WsTransport stays open against a normal auto-pong server (HB-527)', async () => {
	const rig = await startWsServer()
	const transport = new WsTransport({ url: rig.url, keepAliveMs: 100, connectTimeoutMs: 2000 })
	let closes = 0
	transport.onClose(() => {
		closes += 1
	})
	try {
		await transport.connect()
		await sleep(650)
		assert.equal(transport.state, 'open')
		assert.equal(closes, 0)
	} finally {
		await transport.close()
		transport.dispose()
		await rig.close()
	}
})

// ---- HB-526: tracked sends -------------------------------------------------

test('fix: WsTransport.sendTracked resolves on write and rejects TransportError once closed (HB-526)', async () => {
	const rig = await startWsServer()
	const transport = new WsTransport({ url: rig.url, connectTimeoutMs: 2000 })
	try {
		await assert.rejects(
			() => transport.sendTracked(new Uint8Array([1])),
			(err) => err.name === 'TransportError' && err.code === 'transport/not-open'
		)
		await transport.connect()
		await transport.sendTracked(new Uint8Array([1, 2, 3]))
		await transport.close()
		assert.equal(transport.state, 'closed')
		await assert.rejects(
			() => transport.sendTracked(new Uint8Array([1])),
			(err) => err.name === 'TransportError' && err.code === 'transport/not-open'
		)
	} finally {
		transport.dispose()
		await rig.close()
	}
})

test('fix: sendNodeTracked before open rejects with a structured SessionError (HB-526)', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await assert.rejects(
			() => client.session.sendNodeTracked({ tag: 'iq', attrs: {} }),
			(err) => err.name === 'SessionError' && err.code === 'session/not-open'
		)
	} finally {
		await client.end()
	}
})

test('fix: sendNodeTracked resolves through the tracked path and through the synchronous fallback (HB-526)', async () => {
	// Transport WITH sendTracked: the promise settles with the write.
	const trackedRig = makeRig()
	trackedRig.tracked = 'settle'
	const trackedClient = makeClient(trackedRig, { initialCreds: registeredRaw() })
	try {
		await trackedClient.client.connect()
		await trackedClient.client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'tracked-1', type: 'get' } })
		assert.ok(trackedRig.receivedPlain.some((node) => node.attrs?.id === 'tracked-1'))
	} finally {
		await trackedClient.client.end()
	}

	// Transport WITHOUT sendTracked: documented degradation — the
	// promise resolves at synchronous handoff, exactly like sendNode.
	const plainRig = makeRig()
	const plainClient = makeClient(plainRig, { initialCreds: registeredRaw() })
	try {
		await plainClient.client.connect()
		await plainClient.client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'fallback-1', type: 'get' } })
		assert.ok(plainRig.receivedPlain.some((node) => node.attrs?.id === 'fallback-1'))
	} finally {
		await plainClient.client.end()
	}
})

test('fix: a tracked send still in flight is rejected transport-closed when the transport drops (HB-526)', async () => {
	const rig = makeRig()
	rig.tracked = 'never-settle'
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const pending = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'stuck-1', type: 'get' } })
		pending.catch(() => {})
		holder.transport.drop()
		await assert.rejects(pending, (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
	} finally {
		await client.end()
	}
})

test('fix: a tracked send still in flight is rejected transport-closed by end() (HB-526)', async () => {
	const rig = makeRig()
	rig.tracked = 'never-settle'
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	await client.connect()
	const pending = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'stuck-2', type: 'get' } })
	pending.catch(() => {})
	// Let the serialized dispatch take its turn so the write
	// is genuinely in flight (handed to the never-settling
	// tracked send) before end() closes the session.
	await new Promise((resolve) => setTimeout(resolve, 25))
	await client.end()
	await assert.rejects(pending, (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
})

// ---- HB-532: a failed creds load must not mark the creds as loaded --------

test('fix: connect retries the creds load after a store failure instead of running unloaded (HB-532)', async () => {
	const rig = makeRig()
	class FlakyStore extends MemoryCredsStore {
		constructor(creds) {
			super()
			this.storedCreds = creds
			this.failuresLeft = 1
			this.loadCalls = 0
		}

		async load() {
			this.loadCalls += 1
			if (this.failuresLeft > 0) {
				this.failuresLeft -= 1
				throw new Error('rig store read failure')
			}

			return this.storedCreds
		}
	}
	const store = new FlakyStore(normalizeCredentials(registeredRaw()))
	const { client } = makeClient(rig, { credsStore: store })
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err instanceof Error && err.message === 'rig store read failure'
		)
		assert.equal(store.loadCalls, 1)
		// The failed load left the loaded flag unset: the next connect
		// reads the store again and registers on the loaded creds.
		await client.connect()
		assert.equal(store.loadCalls, 2)
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end()
	}
})

// ---- HB-535: an unprocessable early frame fails the handshake -------------

test('fix: a garbage encrypted frame bundled with the server hello rejects connect with handshake-frame-failed (HB-535)', async () => {
	const rig = makeRig()
	rig.poisonEarly = true
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.name === 'SessionError' && err.code === 'session/handshake-frame-failed'
		)
		// The client must not sit fake-open on the dead session.
		assert.notEqual(client.session.state(), 'registered')
		assert.throws(
			() => client.session.sendNode({ tag: 'iq', attrs: {} }),
			(err) => err.name === 'SessionError' && err.code === 'session/not-open'
		)
	} finally {
		await client.end()
	}
})

test('control: the same rig without the poisoned frame connects cleanly (HB-535)', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end()
	}
})

// ---- HB-528: pre-key replenishment after registration ----------------------

const preKeyRig = (countValue) => {
	const rig = makeRig()
	rig.uploads = []
	rig.script = (node) => {
		if (node.tag !== 'iq') {
			return undefined
		}

		const child = Array.isArray(node.content) ? node.content[0] : undefined
		if (node.attrs?.type === 'get' && child?.tag === 'count') {
			return {
				tag: 'iq',
				attrs: { id: node.attrs.id, type: 'result' },
				content: [{ tag: 'count', attrs: { value: countValue } }]
			}
		}

		if (node.attrs?.type === 'set' && node.attrs?.xmlns === 'encrypt') {
			rig.uploads.push(node)
			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result' } }
		}

		return undefined
	}
	return rig
}

const childTags = (node) => (Array.isArray(node.content) ? node.content : []).map((entry) => entry.tag)

test('fix: after registering with an empty server pre-key pool, the client uploads a full bundle (HB-528)', async () => {
	const rig = preKeyRig('0')
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// Minting proves each pair (HB-625 addendum 19), so the
		// upload lands seconds later under load.
		await waitFor(() => uploads.some((payload) => payload.status === 'uploaded'), 30_000)
		const event = uploads.find((payload) => payload.status === 'uploaded')
		assert.equal(event.uploaded, 30)
		assert.equal(event.serverCount, 0)

		assert.equal(rig.uploads.length, 1)
		const stanza = rig.uploads[0]
		assert.equal(stanza.tag, 'iq')
		assert.equal(stanza.attrs.type, 'set')
		assert.equal(stanza.attrs.xmlns, 'encrypt')
		// HB-1035 addendum 54: the bare server address rides the
		// dictionary token form.
		assert.equal(stanza.attrs.to, 's.whatsapp.net')
		// HB-1026: the recorded upload wire shape — siblings under
		// the iq, raw 32-byte key values.
		assert.deepEqual(childTags(stanza), ['registration', 'type', 'identity', 'list', 'skey'])
		const [registrationId, type, identity, list, skey] = stanza.content
		assert.equal(registrationId.content.length, 4)
		assert.deepEqual(Buffer.from(type.content), Buffer.from([5]))
		const ownIdentity = await client.session.signal.identityKeyPair()
		assert.deepEqual(Buffer.from(identity.content), Buffer.from(ownIdentity.publicKey).subarray(1))
		assert.deepEqual(childTags(skey), ['id', 'value', 'signature'])
		assert.equal(list.content.length, 30)
		for (const entry of list.content) {
			assert.equal(entry.tag, 'key')
			assert.deepEqual(childTags(entry), ['id', 'value'])
		}
	} finally {
		await client.end()
	}
})

test('fix: a sufficient server pre-key count skips the upload entirely (HB-528)', async () => {
	const rig = preKeyRig('50')
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// HB-976 addendum 4: this rig restores a stored identity
		// with no signed pre-key record, so the first bundle
		// publishes the mint even at a sufficient count. The
		// unchanged-material skip itself is covered by the
		// fix1460 control (signed pre-key present -> sufficient).
		await waitFor(() => uploads.length === 1)
		assert.equal(uploads[0].status, 'uploaded')
		assert.equal(uploads[0].serverCount, 50)
		assert.equal(rig.uploads.length, 1)
	} finally {
		await client.end()
	}
})
