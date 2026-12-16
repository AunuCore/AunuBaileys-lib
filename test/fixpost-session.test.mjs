// Fix-post regression tests (session/pairing/client batch):
// HB-576 challenge reissue caps (spec pairing Bagian 10: QR max 6, code max 3 per attempt);
// HB-567 (+ facet 2) pre-attempt creds load failures consume the pairing attempt budget;
// HB-558 facet loadCredsOnce must not mark creds loaded before the pairing window restore succeeds;
// SS-002 (HB-558 facet) a future windowStartedAt must not latch the machine in failed forever;
// HB-569 readProtoFields field-count cap;
// SS-004 (HB-553 facet) composeClientPayload structured validation on malformed host input.
//
// Offline pattern copied from test/client.test.mjs: a scripted fake
// Transport whose server side is the real NoiseResponder.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { composeClientPayload, createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	PairingMachine,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials,
	readProtoFields
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800
const WINDOW_MS = 10 * 60 * 1000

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

const rawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

const registeredRaw = () => ({
	identityKey: rawPair(),
	noiseKey: rawPair(),
	registrationId: 4242,
	me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
})

const makeClient = (rig, extra = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
}

const waitFor = async (condition, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error('waitFor timed out')
}

const failingTransportFactory = (counter) => () => {
	counter.calls += 1
	return {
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
}

const FAST_RECONNECT = { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }

const toAwaiting = (mode) => {
	const machine = new PairingMachine()
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch(mode === 'code' ? 'handshake-done-code' : 'handshake-done')
	return machine
}

// ---- HB-576: challenge reissue caps (spec Bagian 10) ----------------------

test('fix HB-576: QR challenge reissues are capped at 6 per attempt', () => {
	const machine = toAwaiting('scan')
	// HB-1028 add. 1: the first challenge is an issuance —
	// 1 issuance + 6 reissues = 7 accepted dispatches.
	for (let i = 0; i < 7; i++) {
		machine.dispatch('challenge-reissued')
	}

	assert.equal(machine.state, 'awaiting-scan')
	assert.throws(
		() => machine.dispatch('challenge-reissued'),
		(err) => err.name === 'SessionError' && err.code === 'session/challenge-reissue-exhausted' && !(err instanceof TypeError)
	)
	// The refused reissue neither moves the machine nor consumes an attempt.
	assert.equal(machine.state, 'awaiting-scan')
	assert.equal(machine.attempts, 0)
})

test('fix HB-576: pairing-code reissues are capped at 3 per attempt', () => {
	const machine = toAwaiting('code')
	// HB-1028 add. 1: 1 issuance + 3 reissues.
	for (let i = 0; i < 4; i++) {
		machine.dispatch('challenge-reissued')
	}

	assert.throws(
		() => machine.dispatch('challenge-reissued'),
		(err) => err.name === 'SessionError' && err.code === 'session/challenge-reissue-exhausted'
	)
	assert.equal(machine.state, 'awaiting-code')
})

test('fix HB-576: the reissue budget is per attempt — a fresh attempt re-arms it, a channel switch does not', () => {
	const machine = toAwaiting('scan')
	for (let i = 0; i < 7; i++) {
		machine.dispatch('challenge-reissued')
	}

	// Switching channels must not launder the QR budget.
	machine.dispatch('begin')
	assert.equal(machine.state, 'awaiting-code')
	machine.dispatch('begin')
	assert.equal(machine.state, 'awaiting-scan')
	assert.throws(
		() => machine.dispatch('challenge-reissued'),
		(err) => err.code === 'session/challenge-reissue-exhausted'
	)

	// The attempt fails and a fresh attempt starts: the budget re-arms.
	machine.dispatch('attempt-failed')
	machine.dispatch('retry')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	for (let i = 0; i < 7; i++) {
		machine.dispatch('challenge-reissued')
	}

	assert.equal(machine.state, 'awaiting-scan')
})

test('fix HB-576: supplyChallenge at the client enforces the QR cap and emits only accepted challenges', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	const qrEvents = []
	client.events.on('qr', (payload) => qrEvents.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		// HB-1028 add. 1: 1 issuance + 6 reissues accepted.
		for (let i = 0; i < 7; i++) {
			client.supplyChallenge({ kind: 'qr', value: `QR-${i}` })
		}

		assert.throws(
			() => client.supplyChallenge({ kind: 'qr', value: 'QR-8' }),
			(err) => err.name === 'SessionError' && err.code === 'session/challenge-reissue-exhausted'
		)
		assert.equal(qrEvents.length, 7, 'a refused reissue is never announced')
		assert.equal(client.session.state(), 'awaiting-scan')
	} finally {
		await client.end()
	}
})

test('fix HB-576: supplyChallenge at the client enforces the code cap at 3', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { pairingMode: 'code' })
	const codeEvents = []
	client.events.on('pairingCode', (payload) => codeEvents.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		// HB-1028 add. 1: 1 issuance + 3 reissues accepted.
		for (let i = 0; i < 4; i++) {
			client.supplyChallenge({ kind: 'code', value: `CODE-${i}` })
		}

		assert.throws(
			() => client.supplyChallenge({ kind: 'code', value: 'CODE-5' }),
			(err) => err.name === 'SessionError' && err.code === 'session/challenge-reissue-exhausted'
		)
		assert.equal(codeEvents.length, 4)
	} finally {
		await client.end()
	}
})

// ---- HB-567: pre-attempt load failures consume the attempt budget ---------

test('fix HB-567: a creds store whose load() always rejects reaches failed after 5 cycles and stops looping', async () => {
	const rig = makeRig()
	let loadCalls = 0
	let factoryCalls = 0
	const store = {
		async load() {
			loadCalls += 1
			throw new Error('rig store is locked')
		},
		async save() {},
		async clear() {}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: store,
		transportFactory: () => {
			factoryCalls += 1
			return new FakeTransport(rig)
		},
		reconnect: FAST_RECONNECT
	})
	try {
		await assert.rejects(() => client.connect())
		await waitFor(() => client.session.state() === 'failed')
		assert.equal(loadCalls, 5, 'each pre-attempt load failure consumed one attempt from the budget')
		assert.equal(factoryCalls, 0, 'no transport ever opened')
		const settledLoadCalls = loadCalls
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(loadCalls, settledLoadCalls, 'the reconnect loop stops once the budget is spent')
	} finally {
		await client.end()
	}
})

test('fix HB-567 facet 2: invalid initialCreds (normalize throws pre-attempt) consume the budget and reach failed', async () => {
	const rig = makeRig()
	let factoryCalls = 0
	const badRaw = registeredRaw()
	badRaw.registrationId = 99_999
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: badRaw,
		transportFactory: () => {
			factoryCalls += 1
			return new FakeTransport(rig)
		},
		reconnect: FAST_RECONNECT
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.name === 'SessionError' && err.code === 'session/bad-credentials'
		)
		await waitFor(() => client.session.state() === 'failed')
		assert.equal(factoryCalls, 0)
	} finally {
		await client.end()
	}
})

test('fix HB-567 facet 2: corrupt stored creds (normalizeLoadedCreds throws pre-attempt) consume the budget and reach failed', async () => {
	const rig = makeRig()
	const corrupt = normalizeCredentials(registeredRaw())
	corrupt.identityKey = { publicKey: Buffer.alloc(16, 2), privateKey: corrupt.identityKey.privateKey }
	let loadCalls = 0
	const store = {
		async load() {
			loadCalls += 1
			return corrupt
		},
		async save() {},
		async clear() {}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: store,
		transportFactory: () => new FakeTransport(rig),
		reconnect: FAST_RECONNECT
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.name === 'SessionError' && err.code === 'session/bad-key-material'
		)
		await waitFor(() => client.session.state() === 'failed')
		assert.equal(loadCalls, 5)
	} finally {
		await client.end()
	}
})

// ---- HB-558 facet: credsLoaded only after the window restore succeeds -----

test('fix HB-558 facet: a pairing-window read that always throws is retried every cycle and never silently resets the budget', async () => {
	const stored = normalizeCredentials(registeredRaw())
	let loadCalls = 0
	let windowCalls = 0
	const store = {
		async load() {
			loadCalls += 1
			return stored
		},
		async save() {},
		async clear() {},
		async loadPairingWindow() {
			windowCalls += 1
			throw new Error('rig window read is broken')
		},
		async savePairingWindow() {},
		async clearPairingWindow() {}
	}
	const factory = { calls: 0 }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: makeRig().rootPair.publicKey,
		certRootSerial: 0,
		credsStore: store,
		transportFactory: failingTransportFactory(factory),
		reconnect: FAST_RECONNECT
	})
	try {
		await assert.rejects(() => client.connect())
		await waitFor(() => client.session.state() === 'failed')
		// Pre-fix the first window-read throw latched credsLoaded=true, the
		// window was never re-read, and the client burned a FRESH budget on
		// transport attempts (5 factory calls). Post-fix every cycle
		// re-reads the window, fails pre-attempt, and consumes the budget.
		assert.equal(factory.calls, 0, 'no transport attempt may run on a budget that was never restored')
		assert.equal(windowCalls, 5)
		assert.equal(loadCalls, 5)
	} finally {
		await client.end()
	}
})

test('fix HB-558 facet control: a stored window with 4 attempts spent leaves exactly one transport attempt', async () => {
	const stored = normalizeCredentials(registeredRaw())
	const store = {
		async load() {
			return stored
		},
		async save() {},
		async clear() {},
		async loadPairingWindow() {
			return { attempts: 4, windowStartedAt: Date.now() }
		},
		async savePairingWindow() {},
		async clearPairingWindow() {}
	}
	const factory = { calls: 0 }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: makeRig().rootPair.publicKey,
		certRootSerial: 0,
		credsStore: store,
		transportFactory: failingTransportFactory(factory),
		reconnect: FAST_RECONNECT
	})
	try {
		await assert.rejects(() => client.connect())
		await waitFor(() => client.session.state() === 'failed')
		assert.equal(factory.calls, 1)
	} finally {
		await client.end()
	}
})

// ---- SS-002: future windowStartedAt ---------------------------------------

test('fix SS-002: a future windowStartedAt is clamped to now — the budget holds for one window, not forever', () => {
	let now = 1_700_000_000_000
	const machine = new PairingMachine({ now: () => now })
	machine.restoreAttemptWindow({ attempts: 5, windowStartedAt: now + 10 * 365 * 24 * 3600 * 1000 })
	// Clamped, not latched and not silently dropped: the spent budget
	// still applies, computed from (at most) now.
	assert.equal(machine.attempts, 5)
	assert.equal(machine.state, 'failed')
	const snapshot = machine.snapshotAttemptWindow()
	assert.ok(snapshot.windowStartedAt <= now && snapshot.windowStartedAt > 0, 'the future start was clamped to now')

	now += WINDOW_MS + 1
	assert.equal(machine.attempts, 0, 'one window after the clamped start the budget is fresh again')
	machine.dispatch('retry')
	assert.equal(machine.state, 'recovering')
})

test('fix SS-002: a partially spent future window keeps its count under the clamp', () => {
	let now = 1_700_000_000_000
	const machine = new PairingMachine({ now: () => now })
	machine.restoreAttemptWindow({ attempts: 2, windowStartedAt: now + 60_000 })
	assert.equal(machine.attempts, 2)
	assert.equal(machine.state, 'idle')
	now += WINDOW_MS + 1
	assert.equal(machine.attempts, 0)
})

// ---- HB-569: readProtoFields field-count cap ------------------------------

test('fix HB-569: readProtoFields rejects a payload with more than 1024 fields with a structured error', () => {
	const tinyField = Uint8Array.of(0x08, 0x00) // field 1, varint 0
	const flood = new Uint8Array(tinyField.length * 5000)
	for (let i = 0; i < 5000; i++) {
		flood.set(tinyField, i * tinyField.length)
	}

	assert.throws(
		() => readProtoFields(flood),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-protobuf' && !(err instanceof TypeError)
	)
})

test('fix HB-569 control: a payload at the field cap still parses', () => {
	const tinyField = Uint8Array.of(0x08, 0x00)
	const atCap = new Uint8Array(tinyField.length * 1024)
	for (let i = 0; i < 1024; i++) {
		atCap.set(tinyField, i * tinyField.length)
	}

	assert.equal(readProtoFields(atCap).length, 1024)
	assert.equal(readProtoFields(Uint8Array.of(0x08, 0x2a)).length, 1)
})

// ---- SS-004: composeClientPayload structured validation -------------------

test('fix SS-004: composeClientPayload rejects malformed host input with structured errors, never raw TypeErrors', () => {
	const creds = normalizeCredentials(registeredRaw())
	const isStructured = (code) => (err) => err.name === 'SessionError' && err.code === code && !(err instanceof TypeError)

	assert.throws(() => composeClientPayload(null), isStructured('session/bad-credentials'))
	assert.throws(() => composeClientPayload({ ...creds, me: { id: 123 } }), isStructured('session/bad-credentials'))
	assert.throws(() => composeClientPayload({ ...creds, me: 'x' }), isStructured('session/bad-credentials'))
	assert.throws(() => composeClientPayload(creds, { passive: 'yes' }), isStructured('session/bad-client-payload-options'))
})

test('fix SS-004 control: composeClientPayload still composes valid input', () => {
	const creds = normalizeCredentials(registeredRaw())
	const payload = composeClientPayload(creds, { passive: true })
	assert.equal(payload.username, 6212345)
	assert.equal(payload.passive, true)
	// HB-715: registered credentials compose a login payload, whose
	// passive default is true (the pre-fix default false was part of
	// the wrong-schema composition).
	assert.equal(composeClientPayload(creds).passive, true)
})
