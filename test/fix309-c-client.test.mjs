// Batch C (3.0.9) client/socket regression tests:
//   HB-895      — CredsStore load()/save()/loadPairingWindow() that
//                 throw SYNCHRONOUSLY escaped the store-timeout race
//                 and surfaced from connect() as the host's raw error.
//   HB-895 add.1 — the same synchronous-throw escape at three more
//                 connect-path call sites: transport.connect(), the
//                 handshake ownPreKeyBundle(), and the post-register
//                 pre-key ownPreKeyBundle() (whose failure event
//                 degraded to code 'unknown').
//   HB-895 add.2 — transport.send() throwing synchronously inside
//                 runHandshake surfaced raw.
//   HB-898      — runHandshake never re-validated transport
//                 attachment: a close delivered synchronously inside
//                 send(firstFlight) parked the handshake to its full
//                 timeout, and one inside send(finish) let the client
//                 announce a session over a dead transport.
//   HB-898 add.1 — doConnect never re-validated attachment after
//                 transport.connect() resolved.
//   HB-899      — detachTransport called host unsubscribe functions
//                 unguarded: a transport that forgets to return one
//                 made end() reject with a raw TypeError and leak
//                 the socket (its close() was never called).
//   HB-899 add.1 — detachTransport skipped a non-function unsubscribe
//                 entry without releasing the handler, so a close
//                 from the dead transport (a ghost close) tore down
//                 the LIVE session on the replacement transport.
//                 onTransportClosed now ignores closes from any
//                 transport but the attached one (HB-571 pattern).
//   HB-901      — NoiseInitiator/NoiseResponder constructors did not
//                 validate required fields: malformed fields from a
//                 JS host surfaced as raw TypeErrors deep in the
//                 flights (and a string prologue was silently
//                 coerced) instead of session/bad-noise-options.
//   HB-906      — the pairing-code alphabet was 36 symbols (A–Z0–9);
//                 the server decodes Crockford Base32
//                 (123456789ABCDEFGHJKLMNPQRSTVWXYZ), so ~61% of
//                 generated codes carried an undecodable symbol.
//   HB-721 add.3 — the version memo survived a closeless handshake
//                 failure: cleanupFailedAttempt detached BEFORE
//                 closing, so onTransportClosed (which clears the
//                 memo) never ran, and the retry reused the stale
//                 version resolution.
//   HB-907      — a persisted pairing window with attempts > 0 and
//                 windowStartedAt 0 latched PairingMachine in
//                 `failed` forever: the zero start mapped to "no
//                 window" and pruneWindow never decayed the count.
//   HB-525 add.2 — a transport close landing while performEnd() was
//                 parked in pairingCodeManager.dispose() emitted a
//                 second 'close': the clean end() was reported
//                 twice, the first time as unexpected: true.
// Each test fails when its fix is neutralized (toggle-verified).
import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { stubSignalProvider } from './helpers/signal-provider.mjs'
import { after, test } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { TransportError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseInitiator,
	NoiseResponder,
	PairingMachine,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	generatePairingCode,
	validatePairingCustomCode
} from '../dist/esm/kernel/session/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => {
	await sleep(0)
	await sleep(0)
}

const waitFor = async (predicate, timeoutMs = 3000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	assert.fail('waitFor timed out')
}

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
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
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
		this.sendCount = 0
		this.closeCalls = 0
		this.disposeCalls = 0
	}

	get state() {
		return this._state
	}

	connect() {
		// A deliberately NON-async method: HB-895 add. 1 needs a
		// transport whose connect() throws before it can return a
		// promise at all.
		if (this.rig.throwConnectSync) {
			throw new Error('boom-sync-connect')
		}

		if (this.rig.rejectConnect) {
			return Promise.reject(this.rig.rejectConnect)
		}

		this._state = 'open'
		this.rig.connectCount += 1
		if (this.rig.closeInConnect) {
			this.emitClose({ code: 1006, reason: 'gone', unexpected: true })
		}

		return Promise.resolve()
	}

	send(data) {
		this.sendCount += 1
		if (this.rig.throwSend) {
			throw new Error('boom-sync-send')
		}

		if (this.rig.silentSend) {
			return
		}

		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		// HB-898 facet B: the close lands synchronously inside the
		// first send, before the flight is ever processed.
		if (this.rig.closeBeforeProcess && this.rig.closeOnSend === this.sendCount) {
			this.emitClose({ code: 1006, reason: 'gone', unexpected: true })
			return
		}

		this.process(data)

		// HB-898 facet A: the close lands synchronously inside the
		// second send, after the finish has been processed.
		if (!this.rig.closeBeforeProcess && this.rig.closeOnSend === this.sendCount) {
			this.emitClose({ code: 1006, reason: 'gone', unexpected: true })
		}
	}

	process(data) {
		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					if (this.rig.garbageHello) {
						this.deliver(frameMessage(Buffer.from('not-a-server-hello')))
						continue
					}

					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			const plain = this.cipher.decrypt(frame)
			const node = decodeNode(plain)
			const reply = this.rig.script?.(node, this)
			if (reply && this.cipher && this._state === 'open') {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		if (this.rig.sync) {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		} else {
			queueMicrotask(() => {
				for (const handler of [...this.dataHandlers]) {
					handler(bytes)
				}
			})
		}
	}

	async close() {
		this.closeCalls += 1
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	emitClose(info) {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler(info)
		}
	}

	drop() {
		this.emitClose({ code: 1006, reason: 'gone', unexpected: true })
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		if (this.rig.noUnsubscribe) {
			return undefined
		}

		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		if (this.rig.noUnsubscribe || this.rig.noCloseUnsubscribe) {
			return undefined
		}

		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		if (this.rig.noUnsubscribe) {
			return undefined
		}

		return () => this.errorHandlers.delete(handler)
	}

	async dispose() {
		this.disposeCalls += 1
		this._state = 'closed'
		if (this.rig.leakHandlersOnDispose) {
			// HB-899 add. 1: a host transport whose dispose does not
			// clear its handlers keeps the client's close handler
			// registered after detach — the ghost-close shape.
			return
		}

		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		script: undefined,
		sync: false,
		noUnsubscribe: false,
		noCloseUnsubscribe: false,
		leakHandlersOnDispose: false,
		throwConnectSync: false,
		rejectConnect: undefined,
		closeInConnect: false,
		throwSend: false,
		silentSend: false,
		closeOnSend: 0,
		closeBeforeProcess: false,
		garbageHello: false
	}
}

const makeClient = (rig, options = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: new MemoryCredsStore(),
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		// Batch 3.0.25 amendment (HB-729 add. 23): unknown
		// reconnect keys now refuse at construction; the
		// fast-recovery intent rides the real backoff shape.
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } },
		...options
	})
	return { client, holder }
}

// ---- HB-895 ----------------------------------------------------------------

class SyncLoadStore extends MemoryCredsStore {
	load() {
		throw new Error('boom-sync-load')
	}
}

test('HB-895: a synchronously-throwing CredsStore.load() surfaces as session/creds-load-failed, not the raw host error', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { credsStore: new SyncLoadStore(), reconnect: { enabled: false } })
	await assert.rejects(
		client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/creds-load-failed' && /boom-sync-load/.test(err.message)
	)
	await client.end()
})

class SyncWindowStore extends MemoryCredsStore {
	loadPairingWindow() {
		throw new Error('boom-sync-window')
	}
}

test('HB-895: a synchronously-throwing loadPairingWindow() surfaces as session/creds-load-failed, not the raw host error', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, {
		credsStore: new SyncWindowStore(),
		initialCreds: registeredRaw(),
		reconnect: { enabled: false }
	})
	await assert.rejects(
		client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/creds-load-failed' && /boom-sync-window/.test(err.message)
	)
	await client.end()
})

class UnpersistedStore extends MemoryCredsStore {
	constructor() {
		super()
		this.saveCalls = 0
	}

	save(creds) {
		this.saveCalls += 1
		if (this.saveCalls === 1) {
			// The pairing-time persist fails ASYNCHRONOUSLY: the
			// client stays unpersisted (validating).
			return Promise.reject(new Error('rig save failed once'))
		}

		// The reconnect-time persist throws SYNCHRONOUSLY.
		throw new Error('boom-sync-save')
	}
}

test('HB-895: a synchronously-throwing CredsStore.save() on the unpersisted-registration path surfaces as session/creds-save-failed', async () => {
	const rig = makeRig()
	rig.script = (node) => {
		if (node.tag === 'iq' && node.attrs.xmlns === 'md') {
			return { tag: 'iq', attrs: { type: 'result', id: node.attrs.id, to: node.attrs.from }, content: [] }
		}

		return undefined
	}
	const store = new UnpersistedStore()
	const { client, holder } = makeClient(rig, { credsStore: store, reconnect: { enabled: false } })
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	client.supplyChallenge({ kind: 'qr', value: 'rig-ref-895' })
	await assert.rejects(client.completePairing(registeredRaw()), (err) => err.code === 'session/creds-save-failed')
	assert.equal(client.session.state(), 'validating')
	holder.transport.drop()
	await flush()
	await assert.rejects(
		client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/creds-save-failed' && /boom-sync-save/.test(err.message)
	)
	await client.end()
})

// ---- HB-895 add. 1 -----------------------------------------------------------

test('HB-895 add. 1: a synchronously-throwing transport.connect() surfaces as session/connect-failed, not the raw host error', async () => {
	const rig = makeRig()
	rig.throwConnectSync = true
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	await assert.rejects(
		client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/connect-failed' && /boom-sync-connect/.test(err.message)
	)
	await client.end()
})

test('HB-895 add. 1: a structured TransportError rejection from transport.connect() passes through untouched (control)', async () => {
	const rig = makeRig()
	rig.rejectConnect = new TransportError('connect-failed', 'rig connect failed')
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	await assert.rejects(client.connect(), (err) => err.code === 'transport/connect-failed' && err.message === 'rig connect failed')
	await client.end()
})

test('HB-895 add. 1: a synchronously-throwing handshake ownPreKeyBundle() surfaces as session/prekey-bundle-failed', async () => {
	const rig = makeRig()
	// HB-789 add. 4: full provider surface; the sync throw is the rig's.
	const provider = stubSignalProvider({
		ownPreKeyBundle() {
			throw new Error('boom-sync-bundle')
		}
	})
	const { client } = makeClient(rig, { signalProvider: provider, reconnect: { enabled: false } })
	await assert.rejects(
		client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/prekey-bundle-failed' && /boom-sync-bundle/.test(err.message)
	)
	await client.end()
})

test('HB-895 add. 1: a synchronously-throwing pre-key ownPreKeyBundle() reports code session/prekey-bundle-failed on the prekeys.upload event, not unknown', async () => {
	const rig = makeRig()
	// Replenishment asks the server count first — answer 0 so
	// the flow reaches the bundle call under test.
	rig.script = (node) => {
		if (node.tag === 'iq' && node.attrs?.type === 'get' && Array.isArray(node.content) && node.content[0]?.tag === 'count') {
			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result' }, content: [{ tag: 'count', attrs: { value: '0' } }] }
		}

		return undefined
	}
	// HB-789 add. 4: full provider surface; the sync throw is the rig's.
	const provider = stubSignalProvider({
		ownPreKeyBundle() {
			throw new Error('boom-sync-bundle')
		}
	})
	const { client } = makeClient(rig, { signalProvider: provider, initialCreds: registeredRaw() })
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	await client.connect()
	await waitFor(() => uploads.length >= 1)
	assert.deepEqual(uploads[0], { status: 'failed', code: 'session/prekey-bundle-failed' })
	await client.end()
})

// ---- HB-895 add. 2 -----------------------------------------------------------

test('HB-895 add. 2: a synchronously-throwing transport.send() in the handshake surfaces as session/handshake-send-failed, not the raw host error', async () => {
	const rig = makeRig()
	rig.throwSend = true
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	await assert.rejects(
		client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/handshake-send-failed' && /boom-sync-send/.test(err.message)
	)
	await client.end()
})

// ---- HB-898 / HB-898 add. 1 ----------------------------------------------------

test('HB-898: a close landing synchronously inside send(finish) rejects the attempt with session/transport-closed — no zombie open', async () => {
	const rig = makeRig()
	rig.closeOnSend = 2
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	const opened = []
	client.events.on('connection', (payload) => opened.push(payload))
	await assert.rejects(client.connect(), (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
	assert.equal(opened.filter((payload) => payload.status === 'open').length, 0)
	assert.equal(client.session.state(), 'recovering')
	await client.end()
})

test('HB-898: a close landing synchronously inside send(firstFlight) rejects with session/transport-closed instead of parking to the handshake timeout', async () => {
	const rig = makeRig()
	rig.closeOnSend = 1
	rig.closeBeforeProcess = true
	// The handshake mints its pre-key bundle before the first
	// flight; pair-proof minting is proof-bound (HB-625
	// addendum 19), so the budget must clear the mint while
	// still distinguishing a parked handshake from the
	// synchronous transport-closed rejection.
	const { client } = makeClient(rig, { reconnect: { enabled: false }, connectTimeoutMs: 10000 })
	await assert.rejects(client.connect(), (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
	await client.end()
})

test('HB-898 add. 1: a close landing synchronously inside transport.connect() rejects with session/transport-closed before the first flight', async () => {
	const rig = makeRig()
	rig.closeInConnect = true
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	const opened = []
	client.events.on('connection', (payload) => opened.push(payload))
	await assert.rejects(client.connect(), (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
	assert.equal(rig.connectCount, 1)
	assert.equal(opened.filter((payload) => payload.status === 'open').length, 0)
	assert.equal(client.session.state(), 'recovering')
	await client.end()
})

test('HB-898 add. 1: a close inside transport.connect() is observed even when the dead transport send() silently no-ops', async () => {
	const rig = makeRig()
	rig.closeInConnect = true
	rig.silentSend = true
	const { client } = makeClient(rig, { reconnect: { enabled: false }, connectTimeoutMs: 300 })
	await assert.rejects(client.connect(), (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
	await client.end()
})

// ---- HB-899 ------------------------------------------------------------------

test('HB-899: end() resolves and closes the socket when the transport forgot to return unsubscribe functions', async () => {
	const rig = makeRig()
	rig.noUnsubscribe = true
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	await client.end()
	assert.equal(holder.transport.closeCalls, 1)
	assert.equal(client.session.state(), 'closed')
	assert.deepEqual(closes, [{ unexpected: false }])
})

test('HB-899: a transport close does not throw out of the close handler when unsubscribe functions are missing, and recovery proceeds', async () => {
	const rig = makeRig()
	rig.noUnsubscribe = true
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	assert.doesNotThrow(() => holder.transport.drop())
	assert.deepEqual(closes, [{ unexpected: true, code: 1006, reason: 'gone' }])
	await waitFor(() => rig.connectCount >= 2 && client.session.state() === 'registered', 30000)
	await client.end()
})

// ---- HB-899 add. 1 ------------------------------------------------------------

// A doubly-broken host transport: onClose() returns no unsubscribe
// (the HB-899 facet-(a) shape) and dispose() does not clear its
// handlers, so the client's close handler stays registered on the
// dead transport after detach — the ghost-close shape of the
// run-2093 adjudication probe (T4).
const answerIq = (node) => {
	if (node.tag === 'iq') {
		return { tag: 'iq', attrs: { type: 'result', id: node.attrs.id, to: node.attrs.from }, content: [] }
	}

	return undefined
}

test('HB-899 add. 1: a ghost close from a detached transport does not kill the live session on the replacement transport', async () => {
	const rig = makeRig()
	rig.noCloseUnsubscribe = true
	rig.leakHandlersOnDispose = true
	rig.rejectConnect = new TransportError('connect-failed', 'rig connect refused')
	rig.script = answerIq
	const transports = []
	const { client } = makeClient(rig, {
		initialCreds: registeredRaw(),
		reconnect: { enabled: false },
		transportFactory: () => {
			const transport = new FakeTransport(rig)
			transports.push(transport)
			return transport
		}
	})
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))

	// Attempt 1 fails at connect(): the leaky transport is detached
	// (its close handler survives — no unsubscribe, leaky dispose).
	await assert.rejects(client.connect(), (err) => err.code === 'transport/connect-failed')
	assert.equal(client.session.state(), 'recovering')
	assert.equal(transports[0].closeHandlers.size, 1)

	// Attempt 2 opens a live session on the replacement transport.
	rig.rejectConnect = undefined
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const replyBefore = await client.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'probe' }, content: [] })
	assert.equal(replyBefore.tag, 'iq')

	// The dead transport fires a LATE close: the ghost must be a
	// no-op — no close event, session stays live, queries resolve.
	const closesBeforeGhost = closes.length
	transports[0].emitClose({ code: 1006, reason: 'late-close-from-dead-transport', unexpected: true })
	await flush()
	assert.equal(closes.length, closesBeforeGhost)
	assert.equal(client.session.state(), 'registered')
	const replyAfter = await client.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'probe' }, content: [] })
	assert.equal(replyAfter.tag, 'iq')
	assert.equal(transports[1].disposeCalls, 0)
	await client.end()
})

test('HB-899 add. 1 control: with a contract-correct first transport the late close has no handler to fire through', async () => {
	const rig = makeRig()
	rig.rejectConnect = new TransportError('connect-failed', 'rig connect refused')
	rig.script = answerIq
	const transports = []
	const { client } = makeClient(rig, {
		initialCreds: registeredRaw(),
		reconnect: { enabled: false },
		transportFactory: () => {
			const transport = new FakeTransport(rig)
			transports.push(transport)
			return transport
		}
	})
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))

	await assert.rejects(client.connect(), (err) => err.code === 'transport/connect-failed')
	assert.equal(transports[0].closeHandlers.size, 0)

	rig.rejectConnect = undefined
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const closesBeforeGhost = closes.length
	transports[0].emitClose({ code: 1006, reason: 'late-close-from-dead-transport', unexpected: true })
	await flush()
	assert.equal(closes.length, closesBeforeGhost)
	assert.equal(client.session.state(), 'registered')
	const replyAfter = await client.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'probe' }, content: [] })
	assert.equal(replyAfter.tag, 'iq')
	await client.end()
})

test('HB-899 add. 1 control: a close from the CURRENT transport still tears the session down', async () => {
	const rig = makeRig()
	rig.script = answerIq
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	holder.transport.drop()
	await flush()
	assert.deepEqual(closes, [{ unexpected: true, code: 1006, reason: 'gone' }])
	assert.equal(client.session.state(), 'recovering')
	await assert.rejects(
		client.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'probe' }, content: [] }),
		(err) => err.code === 'session/not-open'
	)
	await client.end()
})

// ---- HB-901 ------------------------------------------------------------------

test('HB-901: NoiseInitiator rejects malformed required fields with session/bad-noise-options', () => {
	const identity = generateX25519KeyPair()
	const payload = {}
	const bad = (options) =>
		assert.throws(() => new NoiseInitiator(options), (err) => err.name === 'SessionError' && err.code === 'session/bad-noise-options')
	bad({ identity, prologue: undefined, clientPayload: payload })
	bad({ identity, ephemeral: {}, prologue: STREAM_HEADER, clientPayload: payload })
	bad({ identity: undefined, prologue: STREAM_HEADER, clientPayload: payload })
	bad({ identity, prologue: STREAM_HEADER, clientPayload: undefined })
	// A string prologue used to be silently coerced into UTF-8 bytes.
	bad({ identity, prologue: 'abcd', clientPayload: payload })
	const ok = new NoiseInitiator({ identity, prologue: STREAM_HEADER, clientPayload: payload })
	assert.ok(ok.clientHello().length > 0)
})

test('HB-901: NoiseResponder rejects malformed required fields with session/bad-noise-options', () => {
	const rig = makeRig()
	const bad = (options) =>
		assert.throws(() => new NoiseResponder(options), (err) => err.name === 'SessionError' && err.code === 'session/bad-noise-options')
	bad({ identity: undefined, prologue: STREAM_HEADER, certChain: rig.certChain })
	bad({ identity: rig.serverIdentity, prologue: undefined, certChain: rig.certChain })
	bad({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: undefined })
	bad({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: { leaf: {}, intermediate: {} } })
	const ok = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
	assert.ok(ok)
})

// ---- HB-906 ------------------------------------------------------------------

test('HB-906: generated pairing codes only use the Crockford Base32 alphabet the server decodes', () => {
	for (let i = 0; i < 200; i += 1) {
		assert.match(generatePairingCode(), /^[123456789ABCDEFGHJKLMNPQRSTVWXYZ]{8}$/)
	}
})

test('HB-906: custom pairing code validation refuses the excluded symbols 0/I/O/U and accepts 1-9 and L', () => {
	for (const code of ['KAGEMODS', 'KAGE0000', 'KAGEIIII', 'KAGEUUUU', 'kage0abc']) {
		assert.throws(() => validatePairingCustomCode(code), (err) => err.code === 'session/bad-pairing-code')
	}

	for (const code of ['KAGE1111', 'KAGELLLL', 'KAGE7J9P']) {
		assert.equal(validatePairingCustomCode(code), code)
	}
})

// ---- HB-721 add. 3 -------------------------------------------------------------

test('HB-721 add. 3: a closeless handshake failure clears the version memo, so the retry re-resolves the WA version', async () => {
	const rig = makeRig()
	rig.garbageHello = true
	let fetchCalls = 0
	let transports = 0
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: new MemoryCredsStore(),
		initialCreds: registeredRaw(),
		transportFactory: () => {
			transports += 1
			// The garbage hello applies only to the first transport;
			// every retry gets a healthy one (same rig, flag off).
			rig.garbageHello = transports === 1
			return new FakeTransport(rig)
		},
		// Batch 3.0.25 amendment (HB-729 add. 23): see makeClient.
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } },
		fetchLatestVersion: async () => {
			fetchCalls += 1
			return fetchCalls === 1 ? [2, 3000, 1111111111] : [2, 3000, 2222222222]
		}
	})
	await assert.rejects(client.connect())
	await waitFor(() => fetchCalls >= 2 && client.session.state() === 'registered', 30000)
	assert.equal(fetchCalls, 2)
	await client.end()
})

// ---- HB-907 ------------------------------------------------------------------

const WINDOW_MS = 600_000

test('HB-907: a restored window with attempts but a zero start decays after one window instead of latching failed forever', () => {
	let now = 1_700_000_000_000
	const machine = new PairingMachine({ maxAttempts: 5, attemptWindowMs: WINDOW_MS, now: () => now })
	machine.restoreAttemptWindow({ attempts: 5, windowStartedAt: 0 })
	assert.equal(machine.state, 'failed')
	assert.throws(() => machine.dispatch('retry'), (err) => err.code === 'session/attempts-exhausted')
	now += WINDOW_MS + 1000
	assert.equal(machine.attempts, 0)
	machine.dispatch('retry')
	assert.equal(machine.state, 'recovering')
})

test('HB-907: a restored partial budget with a zero start is spent for one window only, not permanently', () => {
	let now = 1_700_000_000_000
	const machine = new PairingMachine({ maxAttempts: 5, attemptWindowMs: WINDOW_MS, now: () => now })
	machine.restoreAttemptWindow({ attempts: 3, windowStartedAt: 0 })
	assert.equal(machine.state, 'idle')
	assert.equal(machine.attempts, 3)
	now += 2 * WINDOW_MS
	assert.equal(machine.attempts, 0)
})

test('HB-907: an empty restored window (0 attempts, 0 start) stays idle and clean (control)', () => {
	const machine = new PairingMachine({ maxAttempts: 5, attemptWindowMs: WINDOW_MS, now: () => 1_700_000_000_000 })
	machine.restoreAttemptWindow({ attempts: 0, windowStartedAt: 0 })
	assert.equal(machine.state, 'idle')
	assert.equal(machine.attempts, 0)
})

// ---- HB-525 add. 2 -------------------------------------------------------------

class HoldingStore extends MemoryCredsStore {
	constructor() {
		super()
		this.saveCalls = 0
		this.held = []
	}

	async save(creds) {
		this.saveCalls += 1
		if (this.saveCalls >= 1) {
			// The manager's first store save is the dispose-time
			// rollback save (the provisional creds live in memory
			// until then): hold it open so the test can land a
			// transport close inside the dispose park.
			await new Promise((resolve) => this.held.push(resolve))
		}

		await super.save(creds)
	}

	releaseHeld() {
		for (const resolve of this.held.splice(0)) {
			resolve()
		}
	}
}

const makePairingCodeClient = () => {
	const rig = makeRig()
	rig.script = () => undefined
	const store = new HoldingStore()
	const { client, holder } = makeClient(rig, { pairingMode: 'code', credsStore: store, reconnect: { enabled: false } })
	return { client, holder, store }
}

test('HB-525 add. 2: a transport close landing during the dispose park of end() does not emit a second close', async () => {
	const { client, holder, store } = makePairingCodeClient()
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-code')
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	let requestError
	const request = client.requestPairingCode('628123456789')
	request.catch((err) => {
		requestError = err
	})
	await sleep(20)
	const endPromise = client.end()
	await waitFor(() => store.held.length >= 1)
	holder.transport.drop()
	await flush()
	store.releaseHeld()
	await endPromise
	assert.deepEqual(closes, [{ unexpected: false }])
	assert.equal(client.session.state(), 'closed')
	assert.equal(requestError?.code, 'session/client-closed')
})

test('HB-525 add. 2: a clean end() with an in-flight pairing-code request still emits exactly one expected close (control)', async () => {
	const { client, store } = makePairingCodeClient()
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-code')
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	const request = client.requestPairingCode('628123456789')
	request.catch(() => {})
	await sleep(20)
	const endPromise = client.end()
	await waitFor(() => store.held.length >= 1)
	store.releaseHeld()
	await endPromise
	assert.deepEqual(closes, [{ unexpected: false }])
	assert.equal(client.session.state(), 'closed')
})
