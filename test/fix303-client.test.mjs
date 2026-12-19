// Fix-batch 3.0.3 regression tests — CLIENT cluster.
//
// Covers: HB-520 add.1 (pre-key upload fabricates success from an iq
// error), HB-648 / SCAN-S4 (ref-less primary_hello burns the
// companion-finish budget), HB-659 + add.1 and HB-681 (ReconnectManager
// dispose leaks the live socket), HB-671 (manager + self-reconnecting
// Client run two sessions), HB-677 + add.1 (cancelPairingCode does not
// cancel in-flight work), HB-685 (connect hangs on a never-settling
// creds store), HB-690 + add.1 + add.2 (no `ended` check after awaits
// in doConnect), HB-692 (released transport never disposed), HB-701
// (synchronously throwing savePairingWindow escapes transition()),
// HB-705 (rotation while the transport is down is silently lost),
// HB-706 (waitForFrame ignores earlyFrames — synchronous transports),
// HB-650 / SCAN-I2 (iq routing binds only the stanza id; the binding
// to the registered to/xmlns/type lives in client.ts routeNode).
// HB-685 facet P3 (a never-settling host saveCreds wedges
// cancelPairingCode/dispose and the provisional persist — the save
// race in PairingCodeManager).
//
// The client rig mirrors test/client.test.mjs (FakeTransport + real
// NoiseResponder, fully offline); the pairing-code tests use the
// manager harness pattern from test/phase2-pairing-code.test.mjs; the
// reconnect-manager tests use the fake-socket pattern from
// test/phase2-runtime.test.mjs. Every test fails without its fix.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { generateKeyPairSync } from 'node:crypto'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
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
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

// The default budget bounds a wedged flow, not the
// assertion: connect + init queries + bundle generation
// legitimately take seconds under load.
const waitFor = async (condition, timeoutMs = 30000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error('waitFor timed out')
}

// CI keepalive (Node 20 runner): the library's creds-load/save
// timeout timers are deliberately unref'd (client withStoreTimeout
// and the save race, PairingCodeManager's default setTimer), so
// while a test awaits only such a timer the event loop holds no
// ref'd handle and the Node 20 runner cancels the pending test
// ("Promise resolution is still pending but the event loop has
// already resolved"). Node 24's runner waits instead, which is why
// this file passes locally. This ref'd interval keeps the loop
// alive for this file only and is cleared by the after() hook below;
// it changes no library behaviour.
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

// ---- client rig ------------------------------------------------------------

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
		// Deliver inbound frames synchronously inside send() (HB-706 / HB-690 add.1).
		sync: false,
		// Hold the server hello until releaseHello() (HB-690).
		holdHello: false,
		// Encrypted stanza delivered right after the client finish lands (HB-690 add.1).
		earlyStanza: undefined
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
		this.heldHello = undefined
		this.disposeCalls = 0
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
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					const hello = frameMessage(this.responder.acceptClientHello(frame))
					if (this.rig.holdHello) {
						this.heldHello = hello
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
				if (this.rig.earlyStanza) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(this.rig.earlyStanza))))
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

	releaseHello() {
		const hello = this.heldHello
		this.heldHello = undefined
		if (hello) {
			this.deliver(hello)
		}
	}

	/** Deliver one server-side encrypted stanza to the client. */
	inject(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
	}

	deliver(bytes) {
		if (this.rig.sync) {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}

			return
		}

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
		this.disposeCalls += 1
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
	const transports = []
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			transports.push(holder.transport)
			return holder.transport
		},
		...extra
	})
	return { client, holder, transports }
}

const findDescendant = (node, tag) => {
	if (!node || typeof node !== 'object') {
		return undefined
	}

	if (node.tag === tag) {
		return node
	}

	if (Array.isArray(node.content)) {
		for (const child of node.content) {
			const found = findDescendant(child, tag)
			if (found) {
				return found
			}
		}
	}

	return undefined
}

// ---- HB-520 add.1: pre-key upload must not fabricate success ----------------

const preKeyRig = (countValue, uploadReplyType) => {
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
			if (uploadReplyType === 'error') {
				return {
					tag: 'iq',
					attrs: { id: node.attrs.id, type: 'error' },
					content: [{ tag: 'error', attrs: { code: '404', text: 'not found' } }]
				}
			}

			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result' } }
		}

		return undefined
	}
	return rig
}

test('HB-520 add.1: an iq error reply to the replenishment upload reports failed, never uploaded', async () => {
	const rig = preKeyRig('0', 'error')
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	const events = []
	client.events.on('prekeys.upload', (payload) => events.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await waitFor(() => events.length >= 1)
		assert.equal(rig.uploads.length, 1, 'the upload was attempted')
		assert.deepEqual(events[0], { status: 'failed', code: 'iq/error' })
		assert.ok(!events.some((payload) => payload.status === 'uploaded'), 'no fabricated success may be emitted')
	} finally {
		await client.end()
	}
})

test('HB-520 add.1: an iq error reply to a rotation upload reports failed with iq/error', async () => {
	const rig = preKeyRig('50', 'error')
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	const events = []
	client.events.on('prekeys.upload', (payload) => events.push(payload))
	try {
		await client.connect()
		// HB-976 addendum 4: the restored identity has no signed
		// pre-key record, so the first bundle publishes the mint and
		// that upload is refused first.
		await waitFor(() => events.length >= 1)
		assert.deepEqual(events[0], { status: 'failed', code: 'iq/error' })
		await client.rotateSignedPreKey()
		const rotation = events[events.length - 1]
		assert.deepEqual(rotation, { status: 'failed', code: 'iq/error' })
		assert.equal(rig.uploads.length, 2)
	} finally {
		await client.end()
	}
})

// ---- HB-705: rotation while the transport is down ----------------------------

test('HB-705: rotating while closed reports failed and the next replenishment publishes the rotated key', async () => {
	const rig = preKeyRig('30', 'result')
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const events = []
	client.events.on('prekeys.upload', (payload) => events.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// HB-976 addendum 4: the first bundle publishes the absent-SPK
		// mint at connect, so one upload precedes the rotation.
		await waitFor(() => events.some((payload) => payload.status === 'uploaded'))
		assert.equal(rig.uploads.length, 1)
		const before = await client.session.signal.ownPreKeyBundle({ oneTimeCount: 0 })

		holder.transport.drop()
		await flush()
		await client.rotateSignedPreKey()
		const after = await client.session.signal.ownPreKeyBundle({ oneTimeCount: 0 })
		assert.equal(after.signedPreKey.keyId, before.signedPreKey.keyId + 1, 'the rotation committed locally')
		assert.deepEqual(events[events.length - 1], { status: 'failed', code: 'session/not-open' })
		assert.equal(rig.uploads.length, 1, 'nothing can upload while the transport is down')

		events.length = 0
		await client.connect()
		await waitFor(() => events.some((payload) => payload.status === 'uploaded'))
		assert.equal(rig.uploads.length, 2, 'the unpublished rotation must be uploaded on reconnect, not swallowed by sufficient')
	} finally {
		await client.end()
	}
})

// ---- HB-705 faset 1: rotation upload throws while open ------------------------

test('HB-705 faset 1: a rotation whose upload throws is marked unpublished and retried on reconnect', async () => {
	const rig = preKeyRig('50', 'error')
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const events = []
	client.events.on('prekeys.upload', (payload) => events.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// HB-976 addendum 4: the absent-SPK mint publishes at connect
		// and is refused first; the rotation is the second attempt.
		await waitFor(() => events.length >= 1)
		assert.deepEqual(events[0], { status: 'failed', code: 'iq/error' })
		assert.equal(rig.uploads.length, 1)

		await client.rotateSignedPreKey()
		assert.deepEqual(events[events.length - 1], { status: 'failed', code: 'iq/error' })
		assert.equal(rig.uploads.length, 2, 'the rotation upload was attempted and refused')

		events.length = 0
		holder.transport.drop()
		await flush()
		await client.connect()
		await waitFor(() => rig.uploads.length >= 3)
		assert.equal(rig.uploads.length, 3, 'the unpublished rotation must be retried on reconnect, not swallowed by sufficient')
	} finally {
		await client.end()
	}
})

// ---- HB-685: never-settling creds store --------------------------------------

test('HB-685: connect() rejects with creds-load-timeout when CredsStore.load() never settles', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	store.load = () => new Promise(() => {})
	const { client } = makeClient(rig, { credsStore: store, credsLoadTimeoutMs: 60, reconnect: { enabled: false } })
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.name === 'SessionError' && err.code === 'session/creds-load-timeout'
		)
	} finally {
		await client.end()
	}
})

test('HB-685: connect() rejects with creds-load-timeout when loadPairingWindow() never settles', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	store.loadPairingWindow = () => new Promise(() => {})
	const { client } = makeClient(rig, {
		credsStore: store,
		initialCreds: registeredRaw(),
		credsLoadTimeoutMs: 60,
		reconnect: { enabled: false }
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.name === 'SessionError' && err.code === 'session/creds-load-timeout'
		)
	} finally {
		await client.end()
	}
})

// ---- HB-690 + add.2: ended checks in doConnect --------------------------------

test('HB-690 add.2: a store load resolving after end() emits no connecting event on the closed client', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	let releaseLoad
	store.load = () =>
		new Promise((resolve) => {
			releaseLoad = () => resolve(undefined)
		})
	const { client } = makeClient(rig, { credsStore: store, reconnect: { enabled: false } })
	const states = []
	client.events.on('connection', (payload) => states.push(payload.state))
	const connectPromise = client.connect()
	const connectAssertion = assert.rejects(
		connectPromise,
		(err) => err.name === 'SessionError' && err.code === 'session/client-closed'
	)
	await flush()
	await client.end()
	assert.deepEqual(states, ['closed'])
	releaseLoad()
	await connectAssertion
	assert.deepEqual(states, ['closed'], 'no connecting event may follow the terminal closed event')
})

test('HB-690: a handshake completing while end() is parked in dispose does not open the closed client', async () => {
	const rig = makeRig()
	const REF = Buffer.from('ref-hb690', 'utf8')
	rig.script = (node) => {
		const link = findDescendant(node, 'link_code_companion_reg')
		if (link?.attrs?.stage === 'companion_hello') {
			return {
				tag: 'iq',
				attrs: { ...node.attrs, type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
			}
		}

		return node
	}
	class GatedStore extends MemoryCredsStore {
		constructor() {
			super()
			this.gateArmed = false
			this.releaseSave = undefined
		}

		async save(creds) {
			if (this.gateArmed) {
				await new Promise((resolve) => {
					this.releaseSave = resolve
				})
			}

			await super.save(creds)
		}
	}
	const store = new GatedStore()
	const { client, holder } = makeClient(rig, {
		pairingMode: 'code',
		pairingCodeTimeoutMs: 30_000,
		credsStore: store,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const states = []
	client.events.on('connection', (payload) => states.push(payload.state))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-code')
	await client.requestPairingCode('628123456789')
	const firstTransport = holder.transport

	// Reconnect attempt: the new transport holds its server hello.
	rig.holdHello = true
	store.gateArmed = true
	firstTransport.drop()
	await waitFor(() => holder.transport !== firstTransport && holder.transport.heldHello !== undefined)

	// end() parks inside the pairing dispose: the rollback save is gated.
	const endPromise = client.end()
	await flush()
	await sleep(20)
	holder.transport.releaseHello()
	await flush()
	await sleep(20)
	assert.equal(
		states.filter((state) => state === 'open').length,
		1,
		'the handshake finishing during end() must not emit a second open'
	)
	store.releaseSave?.()
	await endPromise
	assert.equal(client.session.state(), 'closed')
})

test('HB-690 add.1: end() called from a stanza handler during early-frame processing does not open the client', async () => {
	const rig = makeRig()
	rig.sync = true
	rig.earlyStanza = { tag: 'iq', attrs: { type: 'result', id: 'early-1' } }
	const { client } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const states = []
	client.events.on('connection', (payload) => states.push(payload.state))
	client.session.onNode('iq', () => {
		void client.end()
	})
	await assert.rejects(
		() => client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/client-closed'
	)
	assert.ok(!states.includes('open'), `no open event may fire on an ended client, got ${JSON.stringify(states)}`)
	await client.end()
})

// ---- HB-692: released transport is disposed -----------------------------------

test('HB-692: onTransportClosed disposes the released transport', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const transport = holder.transport
		transport.drop()
		await flush()
		assert.equal(transport.disposeCalls, 1, 'the released transport must be disposed exactly once')
	} finally {
		await client.end()
	}
})

// ---- HB-701: synchronously throwing savePairingWindow --------------------------

test('HB-701: a savePairingWindow that throws synchronously cannot break connect()', async () => {
	const rig = makeRig()
	class SyncThrowStore extends MemoryCredsStore {
		savePairingWindow() {
			throw new Error('boom-sync-savePairingWindow')
		}
	}
	const { client } = makeClient(rig, { credsStore: new SyncThrowStore(), initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end()
	}
})

// ---- HB-706: synchronous transport --------------------------------------------

test('HB-706: a transport that answers synchronously inside send() completes the handshake', async () => {
	const rig = makeRig()
	rig.sync = true
	const { client } = makeClient(rig, { initialCreds: registeredRaw(), connectTimeoutMs: 500, reconnect: { enabled: false } })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end()
	}
})

// ---- HB-650 / SCAN-I2 -----------------------------------------------------------

test('HB-650: a response from a different sender does not settle a pending query; generated ids are unguessable', async () => {
	const rig = makeRig()
	let seenQuery
	rig.script = (node) => {
		if (node.tag === 'iq') {
			seenQuery = node
			return undefined
		}

		return node
	}
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		let settled = false
		const queryPromise = client.session
			.query({ tag: 'iq', attrs: { type: 'get', to: 's.whatsapp.net' }, content: [{ tag: 'ping', attrs: {} }] }, 5000)
			.then((reply) => {
				settled = true
				return reply
			})
		await waitFor(() => seenQuery !== undefined)
		const id = seenQuery.attrs.id
		assert.match(id, /^v3q-[0-9a-f]{18}$/, 'generated query ids must be random, not sequential')

		holder.transport.inject({ tag: 'iq', attrs: { id, type: 'result', from: '999999@s.whatsapp.net' } })
		await sleep(60)
		assert.equal(settled, false, 'a stanza from another sender must not settle the query')

		holder.transport.inject({ tag: 'iq', attrs: { id, type: 'result', from: '@s.whatsapp.net' } })
		const reply = await queryPromise
		// The settled reply carries the server sender in the
		// JID-pair spelling the wire form decodes to
		// (HB-1035 addendum 32); binding treats it as the
		// server address either way.
		assert.equal(reply.attrs.from, '@s.whatsapp.net')
	} finally {
		await client.end()
	}
})

test('HB-1029: a result from the bare server JID (@s.whatsapp.net) settles a query addressed to s.whatsapp.net', async () => {
	const rig = makeRig()
	let seenQuery
	rig.script = (node) => {
		if (node.tag === 'iq' && node.attrs?.xmlns === 'passive') {
			seenQuery = node
			return undefined
		}

		return node
	}
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const queryPromise = client.session.query(
			{ tag: 'iq', attrs: { type: 'set', to: 's.whatsapp.net', xmlns: 'passive' }, content: [{ tag: 'active', attrs: {} }] },
			5000
		)
		await waitFor(() => seenQuery !== undefined)
		holder.transport.inject({
			tag: 'iq',
			attrs: { id: seenQuery.attrs.id, type: 'result', from: '@s.whatsapp.net' },
			content: [{ tag: 'active', attrs: {} }]
		})
		const reply = await queryPromise
		// Settled by the bare server JID; the settled reply
		// carries the JID-pair spelling (HB-1035 addendum 32).
		assert.equal(reply.attrs.from, '@s.whatsapp.net')
	} finally {
		await client.end()
	}
})

test('HB-650: a response with the same id but a different xmlns does not settle the pending query', async () => {
	const rig = makeRig()
	let seenQuery
	rig.script = (node) => {
		if (node.tag === 'iq') {
			seenQuery = node
			return undefined
		}

		return node
	}
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	const orphans = []
	client.session.onNode('iq', (node) => orphans.push(node))
	try {
		await client.connect()
		let settled = false
		const queryPromise = client.session
			.query(
				{ tag: 'iq', attrs: { type: 'get', to: 's.whatsapp.net', xmlns: 'encrypt' }, content: [{ tag: 'count', attrs: {} }] },
				5000
			)
			.then((reply) => {
				settled = true
				return reply
			})
		await waitFor(() => seenQuery !== undefined)
		const id = seenQuery.attrs.id

		holder.transport.inject({ tag: 'iq', attrs: { id, type: 'result', xmlns: 'w:profile:picture' } })
		await sleep(60)
		assert.equal(settled, false, 'a response in another namespace must not settle the query')
		assert.equal(orphans.length, 1, 'the disqualified response falls through to the stanza handlers like any orphan')

		holder.transport.inject({ tag: 'iq', attrs: { id, type: 'result', xmlns: 'encrypt' } })
		const reply = await queryPromise
		assert.equal(reply.attrs.xmlns, 'encrypt')
		assert.equal(orphans.length, 1, 'the bound response is consumed by the query, not the handlers')
	} finally {
		await client.end()
	}
})

test('HB-650: a response with the same id but the other query type does not settle the pending query', async () => {
	const rig = makeRig()
	let seenQuery
	rig.script = (node) => {
		if (node.tag === 'iq') {
			seenQuery = node
			return undefined
		}

		return node
	}
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		let settled = false
		const queryPromise = client.session
			.query(
				{ tag: 'iq', attrs: { type: 'get', to: 's.whatsapp.net', xmlns: 'encrypt' }, content: [{ tag: 'count', attrs: {} }] },
				5000
			)
			.then((reply) => {
				settled = true
				return reply
			})
		await waitFor(() => seenQuery !== undefined)
		const id = seenQuery.attrs.id

		holder.transport.inject({ tag: 'iq', attrs: { id, type: 'set', xmlns: 'encrypt' } })
		await sleep(60)
		assert.equal(settled, false, 'a stanza carrying the other query type is not this query\u2019s response')

		holder.transport.inject({ tag: 'iq', attrs: { id, type: 'result', xmlns: 'encrypt' } })
		const reply = await queryPromise
		assert.equal(reply.attrs.type, 'result')
	} finally {
		await client.end()
	}
})

// ---- pairing-code manager harness (HB-677, HB-677 add.1, HB-648) ---------------

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so the base64 fixture pairs are genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}
const PCM_IDENTITY = genuineB64Pair()
const PCM_NOISE = genuineB64Pair()
const PCM_REF = Buffer.from('ref-test-01', 'utf8')

const pcmBaseCreds = () =>
	normalizeCredentials({
		identityKey: PCM_IDENTITY,
		noiseKey: PCM_NOISE,
		registrationId: 42
	})

const pcmHelloResponse = (ref = PCM_REF) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: ref }] }
	]
})

const pcmHarness = ({ queryImpl } = {}) => {
	const store = new MemoryCredsStore()
	let current = pcmBaseCreds()
	const timers = new Map()
	let timerSeq = 0
	const sent = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node) => (queryImpl ? queryImpl(node) : pcmHelloResponse()),
			sendNode: (node) => {
				sent.push(node)
			}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				await store.save(creds)
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return {
		manager,
		sent,
		get creds() {
			return current
		}
	}
}

const primaryHello = (ref) => ({
	tag: 'notification',
	attrs: {},
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'primary_hello' },
			content: ref ? [{ tag: 'ref', attrs: {}, content: ref }] : []
		}
	]
})

test('HB-648: a primary_hello without a ref does not burn companion-finish attempts', async () => {
	const harness = pcmHarness()
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	for (let i = 0; i < 3; i += 1) {
		assert.equal(harness.manager.handleLinkCodeNotification(primaryHello(undefined)), false)
	}

	assert.equal(harness.manager.companionFinishAttempts, 0, 'ref-less notifications must not spend the finish budget')
	await flush()
	assert.equal(harness.sent.length, 0)
	// The budget is intact: a proper primary_hello still finishes.
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHello(PCM_REF)), true)
	await flush()
	assert.equal(harness.sent.length, 1)
	await harness.manager.dispose()
})

test('HB-677: cancelPairingCode during an in-flight request cancels it — no pending is created', async () => {
	let releaseQuery
	const harness = pcmHarness({
		queryImpl: () =>
			new Promise((resolve) => {
				releaseQuery = () => resolve(pcmHelloResponse())
			})
	})
	const request = harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	const requestAssertion = assert.rejects(
		request,
		(err) => err.name === 'SessionError' && err.code === 'session/pairing-cancelled'
	)
	await flush()
	assert.equal(await harness.manager.cancelPairingCode(), true, 'cancelling an in-flight request reports true')
	releaseQuery()
	await requestAssertion
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.equal(harness.creds.me, undefined, 'provisional credentials are rolled back')
	await harness.manager.dispose()
})

test('HB-677 add.1: cancel after the companion-finish trigger withdraws the finish node', async () => {
	const harness = pcmHarness()
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHello(PCM_REF)), true)
	// Same-tick cancel, exactly the probe shape: the finish flight is
	// queued as a microtask and must observe the cancellation.
	const cancelPromise = harness.manager.cancelPairingCode()
	assert.equal(await cancelPromise, true)
	await flush()
	assert.equal(harness.sent.length, 0, 'the companion_finish node must not be sent after cancel')
	assert.equal(harness.manager.hasPendingPairing, false)
	await harness.manager.dispose()
})

test('HB-677 add.1 control: without cancel, the triggered companion-finish is sent', async () => {
	const harness = pcmHarness()
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHello(PCM_REF)), true)
	await flush()
	assert.equal(harness.sent.length, 1)
	await harness.manager.dispose()
})

// ---- reconnect manager (HB-659, HB-681, HB-671) ----------------------------------

const makeFakeSocket = ({ gateConnect = false } = {}) => {
	const handlers = new Map()
	const socket = {
		handlers,
		connectCalls: 0,
		endCalls: 0,
		releaseConnect: undefined,
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => {
					if (handlers.get(event) === handler) {
						handlers.delete(event)
					}
				}
			}
		},
		async connect() {
			socket.connectCalls += 1
			if (gateConnect) {
				await new Promise((resolve) => {
					socket.releaseConnect = resolve
				})
			}
		},
		async end() {
			socket.endCalls += 1
		},
		emitClose(info) {
			handlers.get('close')?.(info)
		}
	}
	return socket
}

test('HB-659: dispose() ends the live socket', async () => {
	const socket = makeFakeSocket()
	const manager = createReconnectManager({ connect: () => socket, sleep: async () => {} })
	await manager.start()
	assert.equal(socket.connectCalls, 1)
	await manager.dispose()
	assert.equal(socket.endCalls, 1, 'dispose must end the connected socket, not just unsubscribe it')
})

test('HB-659 add.1: dispose() during an in-flight connect() ends the socket', async () => {
	const socket = makeFakeSocket({ gateConnect: true })
	const manager = createReconnectManager({ connect: () => socket, sleep: async () => {} })
	const startPromise = manager.start()
	await flush()
	assert.equal(socket.connectCalls, 1)
	await manager.dispose()
	assert.equal(socket.endCalls, 1, 'the socket is already the manager\u2019s while its connect is in flight')
	socket.releaseConnect()
	await startPromise
	await flush()
	assert.equal(socket.endCalls, 1)
})

test('HB-681 path A: a connect() that succeeds after dispose() still gets its socket ended exactly once', async () => {
	const socket = makeFakeSocket({ gateConnect: true })
	const manager = createReconnectManager({ connect: () => socket, sleep: async () => {} })
	const startPromise = manager.start()
	await flush()
	await manager.dispose()
	socket.releaseConnect()
	await startPromise
	await flush()
	assert.equal(socket.endCalls, 1)
	assert.equal(manager.running, false)
})

test('HB-681 path B: dispose() while parked on a connected socket\u2019s close ends it and settles the loop', async () => {
	const socket = makeFakeSocket()
	const manager = createReconnectManager({ connect: () => socket, sleep: async () => {} })
	await manager.start()
	await manager.dispose()
	await flush()
	assert.equal(socket.endCalls, 1)
	assert.equal(manager.running, false)
})

test('HB-671: the manager ends a dropped Client socket so its internal reconnect cannot run a second session', async () => {
	const rig = makeRig()
	rig.script = (node) => node
	const clients = []
	const transports = []
	const manager = createReconnectManager({
		connect: () => {
			const client = createClient({
				url: 'ws://rig.invalid',
				certRootPublicKey: rig.rootPair.publicKey,
				certRootSerial: 0,
				initialCreds: registeredRaw(),
				// The composition from the ledger: the Client's own
				// reconnect stays ENABLED (the default) under the manager.
				reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } },
				transportFactory: () => {
					const transport = new FakeTransport(rig)
					transports.push(transport)
					return transport
				}
			})
			clients.push(client)
			return client
		},
		sleep: async () => {}
	})
	await manager.start()
	assert.equal(clients.length, 1)
	assert.equal(clients[0].session.state(), 'registered')
	assert.equal(rig.connectCount, 1)

	transports[0].drop()
	await waitFor(() => clients.length === 2 && clients[1].session.state() === 'registered')
	// Give the first client's own reconnect timer ample time to fire
	// if the manager had not ended it.
	await sleep(300)
	assert.equal(rig.connectCount, 2, 'exactly one session per cycle: the dropped client must not reconnect itself')
	assert.equal(clients[0].session.state(), 'closed', 'the manager ended the dropped client')
	await manager.dispose()
	assert.equal(clients[1].session.state(), 'closed')
})

// ---- HB-685 facet P3: a never-settling saveCreds must not wedge pairing ----

const pcmHangingSaveManager = ({ saveTimeoutMs = 50 } = {}) => {
	let current = pcmBaseCreds()
	let hangSave = false
	const manager = new PairingCodeManager({
		port: {
			query: async () => pcmHelloResponse(),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {
				if (hangSave) {
					// Never settles, like a wedged host store.
					await new Promise(() => {})
				}
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs
	})
	return {
		manager,
		setHangSave: (value) => {
			hangSave = value
		},
		get creds() {
			return current
		}
	}
}

test('HB-685 P3: cancelPairingCode settles when the rollback save never settles', async () => {
	const harness = pcmHangingSaveManager()
	const code = await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(code, 'ABCD1234')
	assert.equal(harness.manager.hasPendingPairing, true)
	// The rollback save now hangs; cancel must still settle (its
	// save race times out and the failure is swallowed — the
	// in-memory restore already happened). Pre-fix cancel hung
	// forever here, and end()/dispose() hung with it.
	harness.setHangSave(true)
	const outcome = await Promise.race([
		harness.manager.cancelPairingCode().then(() => 'settled'),
		sleep(2000).then(() => 'TIMEOUT')
	])
	assert.equal(outcome, 'settled', 'cancelPairingCode must settle despite a hanging rollback save')
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.equal(harness.creds?.pairingCode, undefined, 'credentials are rolled back in memory')
})

test('HB-685 P3: a hanging provisional save rejects the request with creds-save-failed', async () => {
	const harness = pcmHangingSaveManager()
	harness.setHangSave(true)
	await assert.rejects(
		Promise.race([
			harness.manager.requestPairingCode('628123456789', 'ABCD1234'),
			sleep(2000).then(() => {
				throw new Error('requestPairingCode never settled')
			})
		]),
		(err) => err.name === 'SessionError' && err.code === 'session/creds-save-failed'
	)
	assert.equal(harness.manager.hasPendingPairing, false, 'no pending pairing is created')
	assert.equal(harness.creds?.pairingCode, undefined, 'credentials are rolled back in memory')
})
