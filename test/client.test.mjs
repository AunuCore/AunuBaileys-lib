// Client facade tests (Wave 3): pairing-machine reconciliation, the
// ClientPayload composer, and createClient end to end against a scripted
// fake Transport whose server side is the real NoiseResponder — the same
// offline pattern as test/session.test.mjs, without sockets.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient, composeClientPayload } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	PAIRING_STATES,
	PairingMachine,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	encodeClientPayload,
	decodeClientPayload,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials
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
		receivedRaw: [],
		// Script for stanza replies: return a node to reply, undefined for silence. Default echoes.
		script: (node) => node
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
	}

	get state() {
		return this._state
	}

	get handlerCount() {
		return this.dataHandlers.size + this.closeHandlers.size + this.errorHandlers.size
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

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
			this.rig.receivedRaw.push(Buffer.from(frame))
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
		// Batch 3.0.25 amendment: pin the wire version so the
		// handshake never waits on the live version fetch —
		// these tests exercise reconnect/pairing timing, and
		// the fetch's network latency (seconds on a proxied
		// link) is not part of what they assert. Auto-catch
		// has its own dedicated tests.
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
}

const waitFor = async (condition, timeoutMs = 3000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error('waitFor timed out')
}

// ---- pairing machine reconciliation --------------------------------------

test('pairing machine exposes exactly the ten spec states', () => {
	assert.deepEqual([...PAIRING_STATES], [
		'idle',
		'connecting',
		'handshake',
		'awaiting-scan',
		'awaiting-code',
		'validating',
		'registered',
		'failed',
		'recovering',
		'closed'
	])
})

test('pairing machine: closed is reachable from many states and is terminal', () => {
	const fromIdle = new PairingMachine()
	fromIdle.dispatch('close')
	assert.equal(fromIdle.state, 'closed')

	const fromAwaiting = new PairingMachine()
	fromAwaiting.dispatch('begin')
	fromAwaiting.dispatch('transport-open')
	fromAwaiting.dispatch('handshake-done')
	assert.equal(fromAwaiting.state, 'awaiting-scan')
	fromAwaiting.dispatch('close')
	assert.equal(fromAwaiting.state, 'closed')

	const fromRegistered = new PairingMachine()
	fromRegistered.dispatch('begin')
	fromRegistered.dispatch('transport-open')
	// handshake -> registered: prior session acknowledged (spec Bagian 5)
	fromRegistered.dispatch('validation-ok')
	assert.equal(fromRegistered.state, 'registered')
	fromRegistered.dispatch('close')
	assert.equal(fromRegistered.state, 'closed')

	const fromFailed = new PairingMachine()
	fromFailed.dispatch('begin')
	fromFailed.dispatch('attempt-failed')
	fromFailed.dispatch('attempts-exhausted')
	assert.equal(fromFailed.state, 'failed')
	fromFailed.dispatch('close')
	assert.equal(fromFailed.state, 'closed')

	for (const machine of [fromIdle, fromAwaiting, fromRegistered, fromFailed]) {
		assert.throws(
			() => machine.dispatch('begin'),
			(err) => err.name === 'SessionError' && err.code === 'session/illegal-transition'
		)
		assert.throws(
			() => machine.dispatch('close'),
			(err) => err.code === 'session/illegal-transition'
		)
	}
})

test('pairing machine: failed retries through recovering; challenges re-issue in place; code path from handshake', () => {
	const machine = new PairingMachine()
	machine.dispatch('begin')
	machine.dispatch('attempt-failed')
	machine.dispatch('attempts-exhausted')
	assert.equal(machine.state, 'failed')
	machine.dispatch('retry')
	assert.equal(machine.state, 'recovering')
	machine.dispatch('retry')
	assert.equal(machine.state, 'connecting')

	const scan = new PairingMachine()
	scan.dispatch('begin')
	scan.dispatch('transport-open')
	scan.dispatch('handshake-done')
	scan.dispatch('challenge-reissued')
	assert.equal(scan.state, 'awaiting-scan')

	const code = new PairingMachine()
	code.dispatch('begin')
	code.dispatch('transport-open')
	code.dispatch('handshake-done-code')
	assert.equal(code.state, 'awaiting-code')
	code.dispatch('challenge-reissued')
	assert.equal(code.state, 'awaiting-code')
})

// ---- ClientPayload composition -------------------------------------------

test('payload composer round-trips the recorded fields', () => {
	const creds = normalizeCredentials(registeredRaw())
	const payload = composeClientPayload(creds, {
		passive: true,
		platform: 1,
		webSubPlatform: 2,
		appVersion: { primary: 2, secondary: 3000, tertiary: 101, quaternary: 7 }
	})
	assert.equal(payload.username, 6212345)
	const roundTripped = decodeClientPayload(encodeClientPayload(payload))
	assert.deepEqual(roundTripped, payload)
})

test('payload composer refuses a non-numeric username and defaults passive to true for a login payload (HB-715)', () => {
	const raw = registeredRaw()
	raw.me = { id: 'not-a-number@s.whatsapp.net' }
	// HB-974 addendum 24: a non-digit me.id is refused at the
	// creds boundary and again at the composer — never composed
	// with the username silently omitted.
	assert.throws(() => normalizeCredentials(raw), (err) => err.code === 'session/bad-credentials')
	const creds = normalizeCredentials(registeredRaw())
	creds.me = { id: 'not-a-number@s.whatsapp.net' }
	assert.throws(() => composeClientPayload(creds), (err) => err.code === 'session/bad-credentials')

	const login = composeClientPayload(normalizeCredentials(registeredRaw()))
	assert.equal(login.username, 6212345)
	// HB-715: a registered identity composes a LOGIN payload — the
	// reference semantics default passive (and pull) to true.
	assert.equal(login.passive, true)
	assert.equal(login.pull, true)
	assert.equal(decodeClientPayload(encodeClientPayload(login)).username, 6212345)
})

test('payload composer without me composes a registration payload with the wire defaults (HB-715)', () => {
	const raw = registeredRaw()
	delete raw.me
	const creds = normalizeCredentials(raw)
	const payload = composeClientPayload(creds, {}, { signedPreKey: { keyId: 1, publicKey: generateX25519KeyPair().publicKey, signature: new Uint8Array(64) } })
	assert.equal(payload.username, undefined)
	// HB-715 + auto-catch: the userAgent is always composed — platform
	// and the bundled floor version are wire defaults now, not inventions
	// the composer withholds (a payload without them decoded empty).
	assert.equal(payload.userAgent.platform, 14)
	assert.deepEqual(payload.userAgent.appVersion, { primary: 2, secondary: 3000, tertiary: 1056665813 })
	// HB-1035 addendum 21: the default sub-platform is
	// WEB_BROWSER (0); hybrid is an explicit host pin.
	assert.deepEqual(payload.webInfo, { webSubPlatform: 0 })
	assert.equal(payload.passive, false)
	assert.equal(payload.pull, false)
	assert.ok(payload.devicePairingData, 'a registration payload carries the device pairing data')
})

// ---- facade ---------------------------------------------------------------

test('sendNode before open throws a structured SessionError', () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	assert.throws(
		() => client.session.sendNode({ tag: 'iq', attrs: {} }),
		(err) => err.name === 'SessionError' && err.code === 'session/not-open'
	)
})

test('connect with registered creds opens in registered state; query travels encrypted and resolves', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	const { client } = makeClient(rig, { credsStore: store, initialCreds: registeredRaw() })
	const connections = []
	client.events.on('connection', (payload) => connections.push(payload.state))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.ok(connections.includes('open'))

		const node = { tag: 'iq', attrs: { type: 'get', to: 's.whatsapp.net' }, content: [{ tag: 'ping', attrs: {} }] }
		const reply = await client.session.query(node, 2000)
		assert.equal(reply.tag, 'iq')
		assert.equal(reply.attrs.type, 'get')
		assert.ok(reply.attrs.id, 'the facade assigns a query id')

		// The stanza the server received is the decrypted form of what left
		// the client — and the raw frame is NOT the plain encoding.
		// HB-1023: registration also sends the passive 'active' iq,
		// so locate the query stanza by id instead of by position.
		const receivedQuery = rig.receivedPlain.find((entry) => entry.attrs.id === reply.attrs.id)
		assert.ok(receivedQuery, 'the rig received the query stanza')
		const receivedIndex = rig.receivedPlain.indexOf(receivedQuery)
		assert.notDeepEqual(rig.receivedRaw[receivedIndex], Buffer.from(encodeNode(receivedQuery)))
	} finally {
		await client.end()
	}
})

test('pairing flow: challenge emits qr; completePairing saves before the creds event and registers', async () => {
	const rig = makeRig()
	class RecordingStore extends MemoryCredsStore {
		constructor() {
			super()
			this.saved = false
		}

		async save(creds) {
			await super.save(creds)
			this.saved = true
		}
	}
	const store = new RecordingStore()
	const { client } = makeClient(rig, { credsStore: store })
	const qrEvents = []
	let credsEventSawSavedDisk = false
	let credsEventPayload
	client.events.on('qr', (payload) => qrEvents.push(payload))
	client.events.on('creds', (payload) => {
		credsEventSawSavedDisk = store.saved
		credsEventPayload = payload
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')

		client.supplyChallenge({ kind: 'qr', value: 'QR-CHALLENGE-1' })
		assert.deepEqual(qrEvents, [{ value: 'QR-CHALLENGE-1' }])
		assert.equal(client.session.state(), 'awaiting-scan')

		const raw = registeredRaw()
		await client.completePairing(raw)
		assert.equal(client.session.state(), 'registered')
		assert.equal(credsEventSawSavedDisk, true, 'creds event must fire only after the store write succeeded')
		// Event payloads carry the redacted public view only: no private keys, no ADV secret.
		assert.equal(credsEventPayload.creds.identityKey, undefined)
		assert.equal(credsEventPayload.creds.noiseKey, undefined)
		assert.equal(credsEventPayload.creds.advSecretKey, undefined)
		assert.equal(credsEventPayload.creds.identityKeyPublic.length, 32)
		assert.equal(credsEventPayload.creds.me.id, raw.me.id)
		const loaded = await store.load()
		assert.equal(loaded.me.id, raw.me.id)
		assert.equal(loaded.registrationId, raw.registrationId)
	} finally {
		await client.end()
	}
})

test('completePairing and supplyChallenge in idle state raise structured SessionErrors', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	await assert.rejects(
		() => client.completePairing(registeredRaw()),
		(err) => err.name === 'SessionError' && err.code === 'session/pairing-not-awaiting'
	)
	assert.throws(
		() => client.supplyChallenge({ kind: 'qr', value: 'X' }),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-challenge-state'
	)
	await client.end()
})

test('query timeout rejects with query-timeout', async () => {
	const rig = makeRig()
	rig.script = () => undefined
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		await assert.rejects(
			() => client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 30),
			(err) => err.name === 'SessionError' && err.code === 'session/query-timeout'
		)
	} finally {
		await client.end()
	}
})

test('fix: the 1001st pending query evicts the oldest one with a structured error, frees its id, and never swallows its response (HB-524)', async () => {
	const rig = makeRig()
	rig.script = () => undefined
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	const all = []
	try {
		await client.connect()
		// The rig answers the last query's stanza with a response for the
		// evicted id: pre-fix that response is swallowed by the stale
		// gate entry; post-fix it must reach the stanza handlers.
		const iqSeen = []
		client.session.onNode('iq', (node) => iqSeen.push(node))
		rig.script = (node) =>
			node.attrs?.id === 'q-1000' ? { tag: 'iq', attrs: { id: 'q-0', type: 'result' } } : undefined

		for (let i = 0; i < 1000; i++) {
			const pending = client.session.query({ tag: 'iq', attrs: { id: `q-${i}`, type: 'get' } }, 30_000)
			// Guard every promise at creation: later queries evict
			// earlier ones, and an eviction rejects immediately — a
			// rejection with no handler yet would surface as unhandled.
			pending.catch(() => {})
			all.push(pending)
		}
		// The 1001st query evicts q-0; its own timeout is short so its
		// wait ends promptly once the rig answers with the q-0 response.
		const last = client.session.query({ tag: 'iq', attrs: { id: 'q-1000', type: 'get' } }, 200)
		last.catch(() => {})
		all.push(last)

		// The evicted query is settled at eviction time, not at its timeout.
		await assert.rejects(all[0], (err) => err.name === 'SessionError' && err.code === 'session/query-evicted')
		// The evicted id is free again: a re-issued query is accepted,
		// not falsely rejected as a duplicate.
		let reissuedRejection = null
		const reissued = client.session.query({ tag: 'iq', attrs: { id: 'q-0', type: 'get' } }, 30_000)
		// Issuing it evicts q-1 in turn; guard the rejection the same way.
		reissued.catch(() => {})
		reissued.catch((err) => {
			reissuedRejection = err
		})
		all.push(reissued)
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.equal(reissuedRejection, null)

		// The response for the evicted id reached the handlers.
		await waitFor(() => iqSeen.length === 1)
		assert.equal(iqSeen[0].attrs.id, 'q-0')
		// The last query itself never got its own response.
		await assert.rejects(last, (err) => err.name === 'SessionError' && err.code === 'session/query-timeout')

		await client.end()
		await Promise.allSettled(all)
	} finally {
		await client.end()
	}
})

test('end is idempotent: pending queries rejected, transport handlers at zero, machine closed', async () => {
	const rig = makeRig()
	rig.script = () => undefined
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	await client.connect()
	const pendingQuery = client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 5000)
	const rejection = assert.rejects(pendingQuery, (err) => err.name === 'SessionError' && err.code === 'session/client-closed')
	await client.end()
	await client.end()
	await rejection
	assert.equal(holder.transport.handlerCount, 0)
	assert.equal(client.session.state(), 'closed')
})

test('unexpected drop schedules a reconnect and the second handshake succeeds', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const states = []
	client.events.on('connection', (payload) => states.push(payload.state))
	try {
		await client.connect()
		assert.equal(rig.connectCount, 1)
		holder.transport.drop()
		await waitFor(() => rig.connectCount === 2 && client.session.state() === 'registered' && states.filter((s) => s === 'open').length === 2)
		assert.ok(states.includes('reconnecting'))
	} finally {
		await client.end()
	}
})

test('fix: an oversize frame header closes the session instead of wedging it open (HB-515)', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// One oversize header (0xffffff, about 16 MiB, above the 10 MiB cap).
		holder.transport.deliver(Uint8Array.of(0xff, 0xff, 0xff))
		await waitFor(() => closes.length === 1)
		// The session no longer claims to be open: sends fail fast.
		assert.throws(
			() => client.session.sendNode({ tag: 'iq', attrs: {} }),
			(err) => err.name === 'SessionError' && err.code === 'session/not-open'
		)
		await assert.rejects(
			() => client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 500),
			(err) => err.name === 'SessionError' && err.code === 'session/not-open'
		)
		// And the session is recoverable: a fresh connect handshakes cleanly.
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const reply = await client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 2000)
		assert.equal(reply.tag, 'iq')
	} finally {
		await client.end()
	}
})

test('fix: pairing attempt budget is enforced — connect failures stop at failed, no hot reconnect loop (HB-516)', async () => {
	const rig = makeRig()
	let factoryCalls = 0
	let failConnect = true
	const holder = { transport: undefined }
	const failingTransport = {
		state: 'closed',
		async connect() {
			throw new Error('rig connect refused')
		},
		send() {
			throw new Error('rig transport is down')
		},
		async close() {},
		dispose() {},
		onData() {
			return () => {}
		},
		onClose() {
			return () => {}
		},
		onError() {
			return () => {}
		}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		initialCreds: registeredRaw(),
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } },
		transportFactory: () => {
			factoryCalls++
			if (failConnect) {
				return failingTransport
			}

			holder.transport = new FakeTransport(rig)
			return holder.transport
		}
	})
	const reconnecting = []
	const pairingStates = []
	client.events.on('connection', (payload) => {
		if (payload.state === 'reconnecting') {
			reconnecting.push(payload)
		}
	})
	client.events.on('pairingState', (payload) => pairingStates.push(payload))
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err instanceof Error && err.message.includes('rig connect refused')
		)
		// Loaded-host wait budget: the assertion is the
		// budget verdict, not the wall time it lands in.
		await waitFor(() => client.session.state() === 'failed' && factoryCalls === 5, 15_000)
		const callsAtFailed = factoryCalls
		const eventsAtFailed = reconnecting.length
		assert.ok(reconnecting.length <= 10, `reconnect events stay bounded, got ${reconnecting.length}`)
		assert.ok(
			pairingStates.some((p) => p.event === 'attempts-exhausted' && p.to === 'failed'),
			'the cooldown is announced as attempts-exhausted -> failed'
		)
		await new Promise((resolve) => setTimeout(resolve, 200))
		assert.equal(factoryCalls, callsAtFailed, 'no further attempts after the budget is spent')
		assert.equal(reconnecting.length, eventsAtFailed, 'no further reconnect events after the budget is spent')
		assert.equal(client.session.state(), 'failed')
		// An explicit reset opens a new window; with the rig healthy the
		// next connect registers, and the reconnect timer is re-armed.
		client.resetPairing()
		assert.equal(client.session.state(), 'idle')
		failConnect = false
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.equal(rig.connectCount, 1)
		holder.transport.drop()
		await waitFor(() => rig.connectCount === 2 && client.session.state() === 'registered')
	} finally {
		await client.end()
	}
})

test('fix: a decrypt failure close runs the recovery path — pending query rejected, reconnect scheduled (HB-525)', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const closes = []
	const states = []
	client.events.on('close', (payload) => closes.push(payload))
	client.events.on('connection', (payload) => states.push(payload.state))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// One pending query that must be rejected by the failure close,
		// not left to hang until its own timeout.
		rig.script = () => undefined
		const pending = client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 5000)
		pending.catch(() => {})
		// A validly framed but undecryptable ciphertext: the GCM tag
		// check fails, so onEncryptedFrame closes the transport.
		const garbage = Uint8Array.from({ length: 48 }, (_, i) => (i * 7 + 1) & 0xff)
		holder.transport.deliver(frameMessage(garbage))
		// The close is reported as unexpected: the host must be able to
		// tell a failure close from a clean shutdown.
		await waitFor(() => closes.length === 1)
		assert.equal(closes[0].unexpected, true)
		// The pending query is rejected promptly with transport-closed,
		// not misleadingly with query-timeout after 5 s.
		await assert.rejects(pending, (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
		// And the session recovers on its own: reconnect re-handshakes.
		await waitFor(() => rig.connectCount === 2 && client.session.state() === 'registered')
		assert.ok(states.includes('reconnecting'))
		rig.script = (node) => node
		const reply = await client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 2000)
		assert.equal(reply.tag, 'iq')
	} finally {
		await client.end()
	}
})

test('fix: a framing failure close also runs the recovery path (HB-525)', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const closes = []
	const states = []
	client.events.on('close', (payload) => closes.push(payload))
	client.events.on('connection', (payload) => states.push(payload.state))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		rig.script = () => undefined
		const pending = client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 5000)
		pending.catch(() => {})
		// The same oversize header as the HB-515 test — but this test
		// pins the recovery that HB-515 left unproven: the close must
		// be unexpected, the pending query must be rejected at once,
		// and the session must reconnect by itself.
		holder.transport.deliver(Uint8Array.of(0xff, 0xff, 0xff))
		await waitFor(() => closes.length === 1)
		assert.equal(closes[0].unexpected, true)
		await assert.rejects(pending, (err) => err.name === 'SessionError' && err.code === 'session/transport-closed')
		await waitFor(() => rig.connectCount === 2 && client.session.state() === 'registered')
		assert.ok(states.includes('reconnecting'))
		rig.script = (node) => node
		const reply = await client.session.query({ tag: 'iq', attrs: { type: 'get' } }, 2000)
		assert.equal(reply.tag, 'iq')
	} finally {
		await client.end()
	}
})
