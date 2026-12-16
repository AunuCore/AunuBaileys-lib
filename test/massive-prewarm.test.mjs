// Prewarm (session warm-up) tests: the scheduled warm-up job from
// spec/resource-budget.md (Prewarm row — exactly 1 active job per
// client, a new job replaces one that has not started, the timer is
// cancelled on dispose/end and the cancellation is observable).
//
// Offline rig only: a scripted fake Transport whose server side is the
// real NoiseResponder, the same pattern as test/client.test.mjs. The
// fast-path claim is proven with call counters on the rig (transport
// connect + handshake hello counts), never with wall-clock timing.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
} from '../dist/esm/kernel/session/index.js'

// The prewarm job timer is unref'd by design (a scheduled warm-up must
// not keep a host process alive), so a test that only awaits a prewarm
// promise can leave the event loop with no ref'd handle — Node 20's
// runner then cancels the pending tests ('Promise resolution is still
// pending but the event loop has already resolved'). Keep one ref'd
// handle for the life of this file; the library timer stays unref'd.
const keepAlive = setInterval(() => {}, 20)
after(() => clearInterval(keepAlive))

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
		helloCount: 0,
		receivedPlain: [],
		failConnect: false,
		connectGate: undefined,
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
		this.rig.connectCount += 1
		if (this.rig.connectGate) {
			await this.rig.connectGate
		}

		if (this.rig.failConnect) {
			throw new Error('rig connect failure')
		}

		this._state = 'open'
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
					this.rig.helloCount += 1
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
		initialCreds: registeredRaw(),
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- (a) fast path --------------------------------------------------------

test('prewarm: first send after prewarm pays no second connect or handshake (rig counters)', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	const prewarmEvents = []
	client.events.on('prewarm', (payload) => prewarmEvents.push(payload))

	await client.prewarm()
	assert.deepEqual(
		prewarmEvents.map((e) => e.status),
		['scheduled', 'started', 'ready']
	)
	assert.equal(rig.connectCount, 1)
	assert.equal(rig.helloCount, 1)
	assert.equal(client.session.state(), 'registered')

	// connect() after a completed warm-up reuses the warmed session:
	// no new transport connect, no new handshake.
	await client.connect()
	assert.equal(rig.connectCount, 1)
	assert.equal(rig.helloCount, 1)

	// The first real send rides the warmed session too.
	const before = rig.receivedPlain.length
	client.session.sendNode({ tag: 'presence', attrs: { type: 'available' } })
	assert.equal(rig.receivedPlain.length, before + 1)
	assert.equal(rig.connectCount, 1)
	assert.equal(rig.helloCount, 1)

	await client.dispose()
})

test('prewarm: a second prewarm() while open is a no-op and builds nothing new', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	await client.prewarm()
	await client.prewarm()
	assert.equal(rig.connectCount, 1)
	assert.equal(rig.helloCount, 1)
	await client.dispose()
})

// ---- budget: exactly one job, replacement is observable -------------------

test('prewarm: a new call replaces a not-yet-started job, observably, and only one job ever runs', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { prewarmDelayMs: 60 })
	const prewarmEvents = []
	client.events.on('prewarm', (payload) => prewarmEvents.push(payload))

	const first = client.prewarm()
	const second = client.prewarm()
	// The replaced job settles (cancelled) instead of hanging or stacking.
	await first
	assert.deepEqual(prewarmEvents[0], { status: 'scheduled' })
	assert.deepEqual(prewarmEvents[1], { status: 'cancelled', reason: 'replaced' })
	assert.deepEqual(prewarmEvents[2], { status: 'scheduled' })

	await second
	assert.equal(rig.connectCount, 1)
	assert.equal(rig.helloCount, 1)
	assert.equal(prewarmEvents.at(-1).status, 'ready')
	await client.dispose()
})

test('prewarm: connect() supersedes a not-yet-started job and starts immediately', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { prewarmDelayMs: 60 })
	const prewarmEvents = []
	client.events.on('prewarm', (payload) => prewarmEvents.push(payload))

	const job = client.prewarm()
	await client.connect()
	await job
	assert.ok(prewarmEvents.some((e) => e.status === 'cancelled' && e.reason === 'superseded-by-connect'))
	assert.equal(client.session.state(), 'registered')
	assert.equal(rig.connectCount, 1)
	await client.dispose()
})

// ---- (b) no leaked timers/listeners on end/dispose mid-prewarm ------------

test('prewarm: end() during the scheduled window cancels the timer — nothing ever connects', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { prewarmDelayMs: 40 })
	const prewarmEvents = []
	const connections = []
	client.events.on('prewarm', (payload) => prewarmEvents.push(payload))
	client.events.on('connection', (payload) => connections.push(payload.state))

	const job = client.prewarm()
	await client.end()
	await job
	assert.deepEqual(prewarmEvents, [{ status: 'scheduled' }, { status: 'cancelled', reason: 'client-ended' }])

	// Well past the scheduled start: the cancelled timer must not fire.
	await sleep(120)
	assert.equal(rig.connectCount, 0)
	assert.equal(rig.helloCount, 0)
	assert.ok(!connections.includes('open'))
	await client.dispose()
	assert.equal(client.events.listenerCount(), 0)
})

test('prewarm: end() during a running job settles it, detaches the transport, and leaves no listeners', async () => {
	const rig = makeRig()
	let releaseGate = () => {}
	rig.connectGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const { client, holder } = makeClient(rig)
	const prewarmEvents = []
	client.events.on('prewarm', (payload) => prewarmEvents.push(payload))

	const job = client.prewarm()
	await waitFor(() => prewarmEvents.some((e) => e.status === 'started'))
	await waitFor(() => holder.transport !== undefined)

	await client.end()
	releaseGate()
	// The job settles with the torn-down attempt instead of hanging.
	await job
	const failed = prewarmEvents.find((e) => e.status === 'failed')
	assert.ok(failed, 'the interrupted job reports failed')
	assert.equal(failed.code, 'session/client-closed')
	assert.equal(holder.transport.handlerCount, 0)
	assert.notEqual(client.session.state(), 'registered')

	// No reconnect or retry leaks out of the ended client.
	const attempts = rig.connectCount
	await sleep(60)
	assert.equal(rig.connectCount, attempts)

	await client.dispose()
	assert.equal(client.events.listenerCount(), 0)
})

test('prewarm: after end(), prewarm() rejects with the same structured error as connect()', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	await client.end()
	await assert.rejects(client.prewarm(), (err) => err.code === 'session/client-closed')
	await assert.rejects(client.connect(), (err) => err.code === 'session/client-closed')
	await client.dispose()
})

// ---- (c) control: connect()/pairing semantics unchanged -------------------

test('prewarm: pairing flow after prewarm is identical to the connect() control', async () => {
	const runFlow = async (warm) => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: undefined })
		const transitions = []
		client.events.on('pairingState', (payload) => transitions.push(`${payload.from}->${payload.to}`))
		if (warm) {
			await client.prewarm()
		} else {
			await client.connect()
		}

		assert.equal(client.session.state(), 'awaiting-scan')
		client.supplyChallenge({ kind: 'qr', value: 'rig-qr-value' })
		await client.completePairing(registeredRaw())
		assert.equal(client.session.state(), 'registered')
		await client.dispose()
		return transitions
	}

	const warmed = await runFlow(true)
	const control = await runFlow(false)
	assert.deepEqual(warmed, control)
})

test('prewarm: a failing warm-up consumes the pairing attempt budget exactly like a failing connect()', async () => {
	const runFailures = async (warm) => {
		const rig = makeRig()
		rig.failConnect = true
		const { client } = makeClient(rig, { reconnect: { enabled: false } })
		const prewarmEvents = []
		client.events.on('prewarm', (payload) => prewarmEvents.push(payload))

		if (warm) {
			// prewarm() itself never rejects for an attempt failure; the
			// failure is reported on the event with its structured code.
			await client.prewarm()
			const failed = prewarmEvents.find((e) => e.status === 'failed')
			assert.ok(failed, 'failed warm-up is reported on the prewarm event')
			assert.equal(typeof failed.code, 'string')
		} else {
			await assert.rejects(client.connect())
		}

		assert.equal(rig.connectCount, 1)
		assert.equal(client.session.state(), 'recovering')

		// Drive both clients to budget exhaustion with plain connect()
		// calls: the warm-up client must need exactly as many further
		// attempts as the control — the warm-up opened no side channel
		// around the budget.
		for (let i = 0; i < 8 && client.session.state() !== 'failed'; i++) {
			await assert.rejects(client.connect())
		}

		assert.equal(client.session.state(), 'failed')
		const total = rig.connectCount
		await client.dispose()
		return total
	}

	const warmedTotal = await runFailures(true)
	const controlTotal = await runFailures(false)
	assert.equal(warmedTotal, controlTotal)
})
