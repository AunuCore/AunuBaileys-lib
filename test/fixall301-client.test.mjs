// Fix-All 3.0.1 regression tests (client + pairing session batch):
// HB-553 store-loaded creds must pass the single normalization point;
// HB-558 pairing attempt budget has persistent 10-minute window semantics;
// HB-563 post-open transport drops consume the pairing attempt budget;
// O-1472-A the public facade can switch the pairing channel while awaiting.
//
// Offline pattern copied from test/client.test.mjs: a scripted fake
// Transport whose server side is the real NoiseResponder.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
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
	normalizeCredentials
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

// ---- HB-553: store-loaded creds pass the normalization point -------------

const corruptStoreCases = [
	{
		name: 'me.id is a number',
		mutate: (creds) => {
			creds.me = { id: 123 }
		},
		code: 'session/bad-credentials'
	},
	{
		name: 'noiseKey.privateKey is 16 bytes (local key, not the peer)',
		mutate: (creds) => {
			creds.noiseKey = { publicKey: creds.noiseKey.publicKey, privateKey: Buffer.alloc(16, 1) }
		},
		code: 'session/bad-key-material'
	},
	{
		name: 'registrationId is out of range',
		mutate: (creds) => {
			creds.registrationId = 99_999
		},
		code: 'session/bad-credentials'
	},
	{
		name: 'identityKey.publicKey is 16 bytes',
		mutate: (creds) => {
			creds.identityKey = { publicKey: Buffer.alloc(16, 2), privateKey: creds.identityKey.privateKey }
		},
		code: 'session/bad-key-material'
	}
]

for (const corruptCase of corruptStoreCases) {
	test(`fix HB-553: store-loaded creds are normalized — ${corruptCase.name} fails structured before any transport opens`, async () => {
		const rig = makeRig()
		const corrupt = normalizeCredentials(registeredRaw())
		corruptCase.mutate(corrupt)
		const store = {
			async load() {
				return corrupt
			},
			async save() {},
			async clear() {}
		}
		let factoryCalls = 0
		const client = createClient({
			url: 'ws://rig.invalid',
			certRootPublicKey: rig.rootPair.publicKey,
			certRootSerial: 0,
			credsStore: store,
			transportFactory: () => {
				factoryCalls += 1
				return new FakeTransport(rig)
			}
		})
		try {
			await assert.rejects(
				() => client.connect(),
				(err) => err.name === 'SessionError' && err.code === corruptCase.code && !(err instanceof TypeError)
			)
			assert.equal(factoryCalls, 0, 'validation happens at the creds boundary, before the transport opens')
		} finally {
			await client.end()
		}
	})
}

test('fix HB-553: valid store-loaded creds still connect and register (control)', async () => {
	const rig = makeRig()
	const stored = normalizeCredentials(registeredRaw())
	const store = {
		async load() {
			return stored
		},
		async save() {},
		async clear() {}
	}
	const { client } = makeClient(rig, { credsStore: store })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.session.creds().me.id, '6212345@s.whatsapp.net')
	} finally {
		await client.end()
	}
})

// ---- HB-558: window semantics on the machine ------------------------------

test('fix HB-558: the attempt window shifts — failed recovers after the window, without a reset', () => {
	let now = 1_000_000
	const machine = new PairingMachine({ maxAttempts: 2, attemptWindowMs: 1000, now: () => now })
	machine.dispatch('begin')
	machine.dispatch('attempt-failed')
	machine.dispatch('retry')
	machine.dispatch('attempt-failed')
	machine.dispatch('attempts-exhausted')
	assert.equal(machine.state, 'failed')
	// Inside the window the budget is still spent.
	assert.throws(
		() => machine.dispatch('retry'),
		(err) => err.code === 'session/attempts-exhausted'
	)
	// After the window shifts the count is computed from the stored
	// timestamps, so the machine recovers on its own — no permanent latch.
	now += 1001
	assert.equal(machine.attempts, 0)
	machine.dispatch('retry')
	assert.equal(machine.state, 'recovering')
	machine.dispatch('retry')
	assert.equal(machine.state, 'connecting')
	machine.dispatch('attempt-failed')
	assert.equal(machine.attempts, 1)
})

test('fix HB-558: attempt window snapshot/restore carries the count across instances', () => {
	let now = 5_000_000
	const options = { maxAttempts: 5, attemptWindowMs: WINDOW_MS, now: () => now }
	const first = new PairingMachine(options)
	first.dispatch('begin')
	first.dispatch('attempt-failed')
	first.dispatch('retry')
	first.dispatch('attempt-failed')
	first.dispatch('retry')
	first.dispatch('attempt-failed')
	assert.equal(first.attempts, 3)
	const snapshot = first.snapshotAttemptWindow()
	assert.equal(snapshot.attempts, 3)

	// A fresh instance (a restarted process) restored from the same
	// snapshot continues the same window instead of re-arming a budget.
	const second = new PairingMachine(options)
	second.restoreAttemptWindow(snapshot)
	assert.equal(second.attempts, 3)
	second.dispatch('begin')
	second.dispatch('attempt-failed')
	second.dispatch('retry')
	const result = second.dispatch('attempt-failed')
	assert.equal(second.attempts, 5)
	assert.equal(result.attemptsExhausted, true)

	// An exhausted snapshot restores straight into the cooldown state.
	const third = new PairingMachine(options)
	third.restoreAttemptWindow(second.snapshotAttemptWindow())
	assert.equal(third.state, 'failed')
	assert.throws(
		() => third.dispatch('retry'),
		(err) => err.code === 'session/attempts-exhausted'
	)

	// An expired snapshot restores as a fresh window.
	now += WINDOW_MS + 1
	const fourth = new PairingMachine(options)
	fourth.restoreAttemptWindow(second.snapshotAttemptWindow())
	assert.equal(fourth.attempts, 0)
	assert.equal(fourth.state, 'idle')
})

test('fix HB-558: restoring a malformed window snapshot is a structured error', () => {
	const machine = new PairingMachine()
	assert.throws(
		() => machine.restoreAttemptWindow({ attempts: -1, windowStartedAt: 0 }),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-window'
	)
	assert.throws(
		() => machine.restoreAttemptWindow(undefined),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-window'
	)
})

// ---- HB-558: persistence across client restarts ---------------------------

test('fix HB-558: a restarted client with the same creds store does not get a fresh attempt budget', async () => {
	const store = new MemoryCredsStore()
	assert.equal(typeof store.savePairingWindow, 'function', 'the creds store persists the pairing window')
	assert.equal(typeof store.loadPairingWindow, 'function', 'the creds store persists the pairing window')
	const counter = { calls: 0 }
	const makeFailingClient = () =>
		createClient({
			url: 'ws://rig.invalid',
			initialCreds: registeredRaw(),
			credsStore: store,
			transportFactory: failingTransportFactory(counter),
			reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
		})

	const first = makeFailingClient()
	try {
		await first.connect().catch(() => {})
		await waitFor(() => first.session.state() === 'failed' && counter.calls === 5)
		// The window reached the store: 5 attempts inside one window.
		await waitFor(async () => (await store.loadPairingWindow())?.attempts === 5)
	} finally {
		await first.end()
	}

	// Restart: same store, same creds identity — the budget is per
	// identity and persistent, so the new instance is still exhausted
	// and must not open a single new transport inside the window.
	const callsBeforeRestart = counter.calls
	const second = makeFailingClient()
	try {
		await assert.rejects(
			() => second.connect(),
			(err) => err.name === 'SessionError' && err.code === 'session/attempts-exhausted'
		)
		assert.equal(counter.calls, callsBeforeRestart, 'no new attempt may fire inside the spent window')
		assert.equal(second.session.state(), 'failed')
	} finally {
		await second.end()
	}
})

test('fix HB-558: a stored window that has already shifted lets a restarted client attempt again', async () => {
	const store = new MemoryCredsStore()
	assert.equal(typeof store.savePairingWindow, 'function', 'the creds store persists the pairing window')
	await store.savePairingWindow({ attempts: 5, windowStartedAt: Date.now() - WINDOW_MS - 1000 })
	const counter = { calls: 0 }
	const client = createClient({
		url: 'ws://rig.invalid',
		initialCreds: registeredRaw(),
		credsStore: store,
		transportFactory: failingTransportFactory(counter),
		reconnect: { enabled: false }
	})
	try {
		// The failure is the transport's, not attempts-exhausted: the
		// shifted window re-armed the budget.
		await assert.rejects(
			() => client.connect(),
			(err) => err.message.includes('rig connect refused')
		)
		assert.equal(counter.calls, 1)
	} finally {
		await client.end()
	}
})

// ---- HB-563: post-open drops consume the budget ---------------------------

test('fix HB-563: repeated transport drops while awaiting-scan reach failed after 5 cycles', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, {
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const pairingEvents = []
	client.events.on('pairingState', (payload) => pairingEvents.push(payload))
	const dropper = setInterval(() => {
		if (holder.transport && holder.transport.state === 'open' && client.session.state() === 'awaiting-scan') {
			holder.transport.drop()
		}
	}, 5)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		// Each reconnect cycle re-resolves the wire version (HB-721 add. 1);
		// under sandbox network latency a cycle takes ~1s, so the budget
		// must cover five full cycles plus handshake time.
		await waitFor(() => client.session.state() === 'failed', 20000)
		assert.ok(
			pairingEvents.some((p) => p.event === 'attempts-exhausted' && p.to === 'failed'),
			'the cooldown is announced as attempts-exhausted -> failed'
		)
		assert.ok(
			pairingEvents.filter((p) => p.event === 'transport-lost').length >= 5,
			'each post-open drop cycle was counted (transport-lost from an awaiting state consumes one attempt)'
		)
		const connectsAtFailed = rig.connectCount
		await new Promise((resolve) => setTimeout(resolve, 200))
		assert.equal(rig.connectCount, connectsAtFailed, 'the reconnect loop stops once the budget is spent')
	} finally {
		clearInterval(dropper)
		await client.end()
	}
})

// ---- O-1472-A: switch the pairing channel from the facade -----------------

test('fix O-1472-A: switchPairingChannel moves between awaiting states and re-arms the matching channel', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	const codes = []
	client.events.on('pairingCode', (payload) => codes.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')

		client.switchPairingChannel('code')
		assert.equal(client.session.state(), 'awaiting-code')
		// The new channel accepts its challenge; the old one is rejected.
		client.supplyChallenge({ kind: 'code', value: '12345678' })
		assert.deepEqual(codes, [{ code: '12345678' }])
		assert.throws(
			() => client.supplyChallenge({ kind: 'qr', value: 'QR-1' }),
			(err) => err.code === 'session/bad-challenge-state'
		)

		client.switchPairingChannel('scan')
		assert.equal(client.session.state(), 'awaiting-scan')
		client.supplyChallenge({ kind: 'qr', value: 'QR-2' })
	} finally {
		await client.end()
	}
})

test('fix O-1472-A: switchPairingChannel validates state and channel with structured errors', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		// From idle (never connected): not an awaiting state.
		assert.throws(
			() => client.switchPairingChannel('code'),
			(err) => err.name === 'SessionError' && err.code === 'session/pairing-not-awaiting'
		)
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.throws(
			() => client.switchPairingChannel('code'),
			(err) => err.name === 'SessionError' && err.code === 'session/pairing-not-awaiting'
		)
		assert.throws(
			() => client.switchPairingChannel('video'),
			(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-channel'
		)
	} finally {
		await client.end()
	}
})
