// Fix batch R2 regression tests:
// HB-611 (+ addendum 1) a provisional pairing-code `me` must never be
//   read as a registration — neither on a mid-wait reconnect nor after
//   a process restart reloads the persisted provisional creds;
// HB-628 PairingCodeManager.requestPairingCode needs an in-flight
//   guard, or two concurrent requests orphan the first pending state
//   and pollute the rollback snapshot with provisional fields;
// HB-629 PairingMachine.transitions must hand out a defensive copy,
//   not the live history array;
// HB-617 + HB-635 ReconnectManager: one failure that both rejects and
//   emits close is ONE retry cycle, driven by a single iterative loop
//   (no double schedule, no recursive chain retention).
//
// Offline throughout: the client tests reuse the fake-transport + real
// Noise responder rig pattern from test/fixpost-session.test.mjs, the
// manager tests the fake-port harness pattern from
// test/phase2-pairing-code.test.mjs.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	PairingCodeManager,
	PairingMachine,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials,
	snapshotCredentials
} from '../dist/esm/kernel/session/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const FAR_FUTURE = 4_102_444_800
const REF = Buffer.from('ref-fixr2-01', 'utf8')
const PHONE = '6281234567890'
const PHONE_JID = `${PHONE}@s.whatsapp.net`

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		issuerSerial: 0,
		key: intermediatePair.publicKey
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

	/** An unexpected mid-session drop, as a network failure would surface. */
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

/** Rig script: companion-hello is answered with a pairing ref; everything else echoes. */
const answerCompanionHello = (node) => {
	const link = findDescendant(node, 'link_code_companion_reg')
	if (link?.attrs?.stage === 'companion_hello') {
		return {
			tag: 'iq',
			attrs: { ...node.attrs, type: 'result' },
			content: [
				{
					tag: 'link_code_companion_reg',
					attrs: {},
					content: [{ tag: 'ref', attrs: {}, content: REF }]
				}
			]
		}
	}

	return node
}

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

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const FAST_RECONNECT = { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }

const rawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

const pairSuccessRaw = () => ({
	identityKey: rawPair(),
	noiseKey: rawPair(),
	registrationId: 4242,
	me: { id: PHONE_JID, name: 'Rig User' }
})

/** Connect a code-mode client, request a code, drop the transport, and wait out the reconnect. */
const connectRequestAndDrop = async () => {
	const rig = makeRig()
	rig.script = answerCompanionHello
	const store = new MemoryCredsStore()
	const { client, holder } = makeClient(rig, {
		pairingMode: 'code',
		pairingCodeTimeoutMs: 30_000,
		credsStore: store,
		reconnect: FAST_RECONNECT
	})
	const transitions = []
	client.events.on('pairingState', (entry) => transitions.push(entry))
	const preKeyEvents = []
	client.events.on('prekeys.upload', (entry) => preKeyEvents.push(entry))

	await client.connect()
	assert.equal(client.session.state(), 'awaiting-code')
	const code = await client.requestPairingCode(PHONE)
	assert.equal(code.length, 8)
	assert.equal(client.session.creds()?.me?.id, PHONE_JID)

	const dropsAt = rig.connectCount
	holder.transport.drop()
	await waitFor(() => rig.connectCount === dropsAt + 1)
	await waitFor(() => client.session.state() === 'awaiting-code')
	// Settle window: a wrongful promotion to registered (the HB-611
	// failure) happened inside the reconnect itself, so a short quiet
	// period afterwards proves nothing is still in flight.
	await new Promise((resolve) => setTimeout(resolve, 100))
	return { rig, store, client, holder, transitions, preKeyEvents }
}

// ---- HB-611 path A: mid-wait reconnect -------------------------------------

test('fix HB-611: a transport drop mid-wait reconnects to awaiting-code, never to registered', async () => {
	const { client, transitions, preKeyEvents } = await connectRequestAndDrop()
	try {
		assert.equal(client.session.state(), 'awaiting-code', 'the reconnect must return to the awaiting state')
		assert.ok(
			transitions.every((entry) => entry.to !== 'registered'),
			`no transition may reach registered, saw ${JSON.stringify(transitions)}`
		)
		assert.equal(preKeyEvents.length, 0, 'onRegistered effects (pre-key upload) must not run for a provisional identity')

		// The pending pairing is still the live one: a second request is
		// refused as pending — not as "already registered".
		await assert.rejects(
			() => client.requestPairingCode(PHONE),
			(err) => err.code === 'session/pairing-conflict' && err.context.reason === 'pending'
		)

		// And it can still complete through the pair-success path.
		await client.completePairing(pairSuccessRaw())
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.session.creds()?.me?.id, PHONE_JID)
		assert.equal(client.session.creds()?.pairingCode, undefined, 'completion clears every provisional marker')
	} finally {
		await client.end()
	}
})

test('fix HB-611: after a mid-wait reconnect, cancel rolls back cleanly and a fresh request works', async () => {
	const { client } = await connectRequestAndDrop()
	try {
		assert.equal(await client.cancelPairingCode(), true, 'the pending pairing survived the reconnect and can be cancelled')
		assert.equal(client.session.creds()?.me, undefined, 'cancel rolls the provisional me back')
		assert.equal(client.session.state(), 'awaiting-code', 'cancel does not strand the machine in registered')

		const code = await client.requestPairingCode(PHONE)
		assert.equal(code.length, 8, 'a fresh pairing code can be requested after the cancel')
		assert.equal(await client.cancelPairingCode(), true)
	} finally {
		await client.end()
	}
})

// ---- HB-611 addendum 1: provisional creds survive a restart -----------------

// Real generated pairs: the addendum test feeds these creds into a
// live Noise handshake after the simulated restart, so the public
// halves must be the true counterparts of the private halves.
const baseCreds = () =>
	normalizeCredentials({
		identityKey: rawPair(),
		noiseKey: rawPair(),
		registrationId: 42
	})

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

test('fix HB-611 addendum: persisted provisional creds reload as unregistered after a restart', async () => {
	// Produce exactly what a pairing-code request persists, through the
	// real manager against a real creds store — then abandon the
	// manager without dispose, the way a process death would.
	const store = new MemoryCredsStore()
	let current = baseCreds()
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				await store.save(snapshotCredentials(creds))
			},
			isRegistered: () => current?.me !== undefined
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
	await manager.requestPairingCode(PHONE, 'ABCD1234')
	const stored = await store.load()
	assert.equal(stored.me?.id, PHONE_JID, 'setup: the provisional me was persisted')
	assert.equal(stored.pairingCode, 'ABCD1234', 'setup: the provisional markers were persisted')

	// Restart: a fresh client loads through the real load path.
	const rig = makeRig()
	rig.script = answerCompanionHello
	const { client } = makeClient(rig, {
		pairingMode: 'code',
		pairingCodeTimeoutMs: 30_000,
		credsStore: store,
		reconnect: FAST_RECONNECT
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code', 'a restarted provisional session must not load as registered')
		assert.equal(client.session.creds()?.me, undefined, 'the provisional me is dropped with its markers at load')
		assert.equal(await client.cancelPairingCode(), false, 'no pairing is pending after a restart — same as a fresh client')

		const code = await client.requestPairingCode(PHONE)
		assert.equal(code.length, 8, 'a fresh code can be requested — no pairing-conflict from a phantom registration')
		assert.equal(await client.cancelPairingCode(), true)
	} finally {
		await client.end()
	}
})

// ---- HB-611 controls: real registrations are untouched ----------------------

test('fix HB-611 control: a completed pairing still reloads as registered after a restart', async () => {
	const rig = makeRig()
	rig.script = answerCompanionHello
	const store = new MemoryCredsStore()
	const first = makeClient(rig, {
		pairingMode: 'code',
		pairingCodeTimeoutMs: 30_000,
		credsStore: store,
		reconnect: FAST_RECONNECT
	})
	await first.client.connect()
	await first.client.requestPairingCode(PHONE)
	await first.client.completePairing(pairSuccessRaw())
	assert.equal(first.client.session.state(), 'registered')
	await first.client.end()

	const second = makeClient(rig, { pairingMode: 'code', credsStore: store, reconnect: FAST_RECONNECT })
	try {
		await second.client.connect()
		assert.equal(second.client.session.state(), 'registered', 'pair-success creds carry no markers and reload as registered')
		assert.equal(second.client.session.creds()?.me?.id, PHONE_JID)
	} finally {
		await second.client.end()
	}
})

test('fix HB-611 control: stored marker-free registered creds load and connect as registered', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	await store.save(
		normalizeCredentials({
			identityKey: rawPair(),
			noiseKey: rawPair(),
			registrationId: 4242,
			me: { id: PHONE_JID, name: 'Rig User' }
		})
	)
	const { client } = makeClient(rig, { credsStore: store, reconnect: FAST_RECONNECT })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.session.creds()?.me?.id, PHONE_JID)
	} finally {
		await client.end()
	}
})

// ---- HB-628: concurrent requestPairingCode ----------------------------------

test('fix HB-628: two concurrent requests — exactly one fulfills, the other rejects pairing-in-progress, rollback is exact', async () => {
	const store = new MemoryCredsStore()
	let current = baseCreds()
	const before = current
	const timers = new Map()
	let timerSeq = 0
	let queryCount = 0
	let releaseQuery
	let queryGate = new Promise((resolve) => {
		releaseQuery = resolve
	})
	const manager = new PairingCodeManager({
		port: {
			query: async () => {
				queryCount += 1
				await queryGate
				return helloResponse()
			},
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				await store.save(snapshotCredentials(creds))
			},
			// Flag-only host (the standalone-manager shape): registration
			// never masks the race the way the client's provisional `me`
			// accidentally did.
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

	const first = manager.requestPairingCode(PHONE)
	const second = manager.requestPairingCode(PHONE)
	await assert.rejects(
		second,
		(err) => err.name === 'SessionError' && err.code === 'session/pairing-in-progress' && err.context.reason === 'in-flight',
		'the concurrent second request must reject with the in-flight error, synchronously gated before any query'
	)
	releaseQuery()
	const code = await first
	assert.equal(code.length, 8)
	assert.equal(queryCount, 1, 'exactly one companion-hello query went out')
	assert.equal(manager.pendingCode, code)

	// Cancel restores the EXACT pre-request creds: no provisional
	// residue from either call (the second call never took a snapshot).
	assert.equal(await manager.cancelPairingCode(), true)
	assert.deepEqual(current, before)
	assert.deepEqual(await store.load(), before)

	// A sequential request after the first settled still works.
	queryGate = Promise.resolve()
	const code2 = await manager.requestPairingCode(PHONE)
	assert.equal(code2.length, 8)
	assert.equal(queryCount, 2)
	assert.equal(await manager.cancelPairingCode(), true)
	assert.deepEqual(current, before)
	assert.equal(timers.size, 0, 'no timer is left behind')
})

// ---- HB-629: transitions defensive copy --------------------------------------

test('fix HB-629: mutating the returned transitions array leaves the machine history untouched and capped', () => {
	const machine = new PairingMachine()
	machine.dispatch('begin')
	const view = machine.transitions
	assert.equal(view.length, 1)
	view.length = 0
	for (let i = 0; i < 70; i++) {
		view.push({ from: 'idle', event: 'begin', to: 'connecting' })
	}

	assert.equal(view.length, 70, 'setup: the returned array really was mutated')
	assert.equal(machine.transitions.length, 1, 'the real history is unchanged by clearing/pushing the copy')
	assert.equal(machine.transitions[0].from, 'idle')

	// Entries are copies too: rewriting one must not rewrite history.
	const view2 = machine.transitions
	view2[0].from = 'closed'
	assert.equal(machine.transitions[0].from, 'idle')

	// Drive the real history past the cap: it stays capped at 64.
	for (let i = 0; i < 40; i++) {
		machine.dispatch('transport-lost')
		machine.dispatch('retry')
	}

	assert.equal(machine.transitions.length, 64, 'the internal history remains capped at HISTORY_LIMIT')
	const view3 = machine.transitions
	view3.push({ from: 'idle', event: 'begin', to: 'connecting' })
	assert.equal(machine.transitions.length, 64, 'pushing the copy cannot grow the real history past the cap')
})

// ---- HB-617 + HB-635: ReconnectManager single loop ----------------------------

const makeGatedSleep = () => {
	const waits = []
	const sleep = (ms) =>
		new Promise((resolve) => {
			waits.push({ ms, resolve })
		})
	return { waits, sleep }
}

const makeFailingSocket = (mode) => {
	const handlers = new Map()
	return {
		handlers,
		connectCalls: 0,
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
			this.connectCalls += 1
			if (mode === 'reject-and-close') {
				// The close-first failure shape: the close event fires
				// synchronously inside connect(), which then rejects.
				this.emitClose({ unexpected: true, code: 1006 })
			}

			throw new Error('rig connect refused')
		},
		async end() {},
		emitClose(info) {
			handlers.get('close')?.(info)
		}
	}
}

test('fix HB-617: a connect failure that both rejects AND emits close schedules exactly one retry', async () => {
	for (const mode of ['reject-and-close', 'reject-only']) {
		const sockets = []
		const { waits, sleep } = makeGatedSleep()
		const manager = createReconnectManager({
			connect: () => {
				const socket = makeFailingSocket(mode)
				sockets.push(socket)
				return socket
			},
			sleep
		})
		const started = manager.start()
		started.catch(() => {})
		await flush()
		assert.equal(sockets.length, 1, `${mode}: one socket for the first attempt`)
		assert.equal(manager.attempts, 1, `${mode}: one attempt counted`)
		assert.equal(waits.length, 1, `${mode}: exactly ONE backoff wait is pending for the single failure (pre-fix: two chains, two waits)`)
		assert.equal(waits[0].ms, 1000, `${mode}: the single wait uses the recorded first backoff`)

		waits[0].resolve()
		await flush()
		assert.equal(sockets.length, 2, `${mode}: exactly one retry socket after one backoff`)
		assert.equal(manager.attempts, 2, `${mode}: the attempt budget burned exactly once per cycle`)
		assert.equal(waits.length, 2, `${mode}: the second failure also schedules exactly one wait`)
		assert.equal(waits[1].ms, 2000, `${mode}: backoff advances once per cycle, not twice`)

		await manager.dispose()
		waits[1].resolve()
		await flush()
		assert.equal(sockets.length, 2, `${mode}: dispose settles the loop — no further socket spawns`)
		assert.equal(manager.running, false)
	}
})

test('fix HB-617/635: attemptCount increments once per failed cycle and giveUp fires after exactly maxAttempts cycles', async () => {
	const sockets = []
	const giveUps = []
	const { waits, sleep } = makeGatedSleep()
	const manager = createReconnectManager({
		connect: () => {
			const socket = makeFailingSocket('reject-and-close')
			sockets.push(socket)
			return socket
		},
		maxAttempts: 3,
		onGiveUp: (code) => giveUps.push(code),
		sleep
	})
	const started = manager.start()
	await flush()
	assert.equal(manager.attempts, 1)
	waits[0].resolve()
	await flush()
	assert.equal(manager.attempts, 2)
	assert.equal(giveUps.length, 0)
	waits[1].resolve()
	await flush()
	await started
	assert.equal(manager.attempts, 3, 'exactly maxAttempts cycles ran')
	assert.equal(sockets.length, 3)
	assert.equal(waits.length, 2, 'no backoff wait is scheduled after the final cycle')
	assert.equal(giveUps.length, 1, 'giveUp fired exactly once')
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('fix HB-635: 200 consecutive failed cycles complete through the flat loop and dispose settles cleanly', async () => {
	let socketCount = 0
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => {
			socketCount += 1
			return makeFailingSocket('reject-and-close')
		},
		maxAttempts: 200,
		onGiveUp: (code) => giveUps.push(code),
		sleep: async () => {}
	})
	// Completion is the assertion: a recursive driver would still
	// finish here, but only the single owned loop also keeps exactly
	// one attempt per cycle across all 200 (checked below) and leaves
	// nothing pending for dispose to chase.
	await manager.start()
	assert.equal(manager.attempts, 200)
	assert.equal(socketCount, 200)
	assert.equal(giveUps.length, 1)
	await manager.dispose()
	assert.equal(manager.running, false)
	await flush()
	assert.equal(socketCount, 200, 'nothing retries after dispose')
})
