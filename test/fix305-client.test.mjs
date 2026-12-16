// Fix-batch 3.0.5 regression tests — CLIENT / SESSION / TRANSPORT cluster.
//
// Covers: HB-677 add.2 + HB-731 (dispose/end must await an in-flight
// pairing-code request's rollback), HB-567 facet 3 (end() mid-handshake
// must not spend pairing budget), HB-748 (never-settling version
// resolution), HB-767 (never-settling ownPreKeyBundle), HB-771
// (never-settling transport.connect), HB-772 (WsTransport null
// options), HB-782 (backoffDelay null options), HB-783
// (PairingCodeManager null options), HB-721 add.1 (registered
// reconnect: version re-resolution + attempt budget), HB-749
// (decodeNode interop retry amplification), HB-750 + addendum +
// add.2 (pairing completion vs transport drop / failed save / pending
// expiry), HB-527 add.2 (partialFrameTimeoutMs plumbing to the default
// transport), HB-676 add.4 (PairingMachine non-finite clock).
// HB-765's fix site is src/services/newsletter.ts — outside this
// cluster, no test here.
//
// The client rig mirrors test/fix303-client.test.mjs (FakeTransport +
// real NoiseResponder, fully offline); the pairing-code tests use the
// manager harness pattern from test/phase2-pairing-code.test.mjs.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { stubSignalProvider } from './helpers/signal-provider.mjs'
import { generateKeyPairSync } from 'node:crypto'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { PairingMachine } from '../dist/esm/kernel/session/index.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { backoffDelay, WsTransport } from '../dist/esm/kernel/transport/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseInitiator,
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

const waitFor = async (condition, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error('waitFor timed out')
}

// CI keepalive (Node 20 runner): several library timers on the paths
// exercised here are deliberately unref'd, so while a test awaits only
// such a timer the event loop may hold no ref'd handle and the Node 20
// runner cancels the pending test. This ref'd interval keeps the loop
// alive for this file only and is cleared by the after() hook below.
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
		script: (node) => node,
		holdHello: false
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

/** Script that answers companion_hello with a ref and echoes everything else. */
const companionHelloScript = (rig, ref = Buffer.from('ref-fix305', 'utf8')) => {
	rig.script = (node) => {
		const link = findDescendant(node, 'link_code_companion_reg')
		if (link?.attrs?.stage === 'companion_hello') {
			return {
				tag: 'iq',
				attrs: { ...node.attrs, type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: ref }] }]
			}
		}

		return node
	}
}

// ---- HB-772 / HB-782 / HB-783: structured errors, never raw TypeError ------

test('HB-772: WsTransport with null or undefined options throws a structured TransportError', () => {
	for (const bad of [null, undefined]) {
		assert.throws(
			() => new WsTransport(bad),
			(err) => err.name === 'TransportError' && err.code === 'transport/bad-options',
			`options=${String(bad)} must fail structured, not with a raw TypeError`
		)
	}

	const ok = new WsTransport({ url: 'ws://rig.invalid' })
	assert.equal(ok.state, 'idle')
	ok.dispose()
})

test('HB-782: backoffDelay(0, null) refuses structured instead of throwing a raw TypeError', () => {
	// HB-975 addendum 29: a present null options container is a
	// caller error, refused with the structured bad-options
	// verdict — only an omitted options value defaults.
	assert.throws(() => backoffDelay(0, null), (err) => err.code === 'transport/bad-options')
	assert.throws(() => backoffDelay(2, null), (err) => err.code === 'transport/bad-options')
	// Controls: the documented shapes keep their exact values.
	assert.equal(backoffDelay(0), 1000)
	assert.equal(backoffDelay(0, {}), 1000)
	assert.equal(backoffDelay(0, { baseMs: 500 }), 500)
	assert.equal(backoffDelay(1, { baseMs: 500, factor: 3, maxMs: 60_000 }), 1500)
})

test('HB-783: PairingCodeManager with null options throws a structured SessionError', () => {
	assert.throws(
		() => new PairingCodeManager(null),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-code-options'
	)
	assert.throws(
		() => new PairingCodeManager(undefined),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-code-options'
	)
})

// ---- HB-676 add.4: PairingMachine non-finite clock --------------------------

const burnBudget = (machine) => {
	machine.dispatch('begin')
	for (let i = 0; i < 5; i += 1) {
		if (i > 0) {
			machine.dispatch('retry')
		}

		machine.dispatch('attempt-failed')
	}

	machine.dispatch('attempts-exhausted')
	assert.equal(machine.state, 'failed')
}

test('HB-676 add.4: a NaN clock cannot poison the attempt window — the snapshot stays finite and restorable', () => {
	const machine = new PairingMachine({ now: () => NaN })
	burnBudget(machine)
	const snapshot = machine.snapshotAttemptWindow()
	assert.equal(snapshot.attempts, 5)
	assert.ok(Number.isFinite(snapshot.windowStartedAt), `windowStartedAt must be finite, got ${String(snapshot.windowStartedAt)}`)
	assert.doesNotThrow(() => new PairingMachine().restoreAttemptWindow(snapshot))
})

test('HB-676 add.4: an Infinity clock cannot latch the attempt window either', () => {
	const machine = new PairingMachine({ now: () => Infinity })
	burnBudget(machine)
	const snapshot = machine.snapshotAttemptWindow()
	assert.ok(Number.isFinite(snapshot.windowStartedAt), `windowStartedAt must be finite, got ${String(snapshot.windowStartedAt)}`)
	assert.doesNotThrow(() => new PairingMachine().restoreAttemptWindow(snapshot))
})

test('HB-676 add.4 control: a finite clock still shifts the window and un-latches failed', () => {
	let t = 1_000_000
	const machine = new PairingMachine({ now: () => t })
	burnBudget(machine)
	assert.throws(() => machine.dispatch('retry'), (err) => err.code === 'session/attempts-exhausted')
	t += 11 * 60 * 1000
	machine.dispatch('retry')
	assert.equal(machine.state, 'recovering')
})

// ---- pairing-code manager harness (HB-731, HB-677 add.2, HB-750 add.2) -----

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

const pcmHarness = ({ queryImpl, registered = () => false } = {}) => {
	let current = pcmBaseCreds()
	const timers = new Map()
	let timerSeq = 0
	const saves = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node) => (queryImpl ? queryImpl(node) : pcmHelloResponse()),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				saves.push(creds)
			},
			isRegistered: registered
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
		saves,
		timers,
		get creds() {
			return current
		},
		setCreds: (creds) => {
			current = creds
		}
	}
}

test('HB-731: dispose() waits for the in-flight request rollback to land before returning', async () => {
	const events = []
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
	assert.equal(typeof releaseQuery, 'function', 'the companion-hello query is in flight')

	let disposeResolved = false
	const disposePromise = harness.manager.dispose().then(() => {
		disposeResolved = true
		events.push('dispose-resolved')
	})
	await flush()
	await sleep(20)
	assert.equal(disposeResolved, false, 'dispose must not return while the request (and its rollback) is still in flight')

	releaseQuery()
	await disposePromise
	await requestAssertion
	assert.equal(disposeResolved, true)
	// The rollback save (the last save, carrying the pre-request
	// snapshot with no provisional code) landed before dispose returned.
	assert.ok(harness.saves.length >= 1, 'the rollback save happened')
	const rollbackSave = harness.saves[harness.saves.length - 1]
	assert.equal(rollbackSave.pairingCode, undefined)
	assert.equal(harness.creds.pairingCode, undefined, 'credentials are rolled back in memory')
	assert.equal(harness.manager.hasPendingPairing, false)
})

test('HB-750 add.2: pending expiry does not roll back credentials that already carry a registration', async () => {
	let registered = false
	const harness = pcmHarness({ registered: () => registered })
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(harness.manager.hasPendingPairing, true)
	const savesBefore = harness.saves.length

	// A completion lands while the pending state is still formally
	// alive: the live credentials now carry a server-issued `me` with
	// no provisional markers, and the host reports registered.
	const completed = pcmBaseCreds()
	completed.me = { id: '628123456789@s.whatsapp.net' }
	harness.setCreds(completed)
	registered = true

	// Fire the pending expiry timer.
	const timer = [...harness.timers.values()][0]
	assert.ok(timer, 'the pending expiry timer is armed')
	timer.fn()
	await flush()

	assert.equal(harness.creds.me?.id, '628123456789@s.whatsapp.net', 'expiry must not strip a completed registration')
	assert.equal(harness.saves.length, savesBefore, 'no rollback save may be written by the expiry')
	assert.equal(harness.manager.hasPendingPairing, false, 'the pending state still ends')
	await harness.manager.dispose()
})

// ---- HB-677 add.2: client end() waits for the in-flight rollback -----------

test('HB-677 add.2: client end() does not return while an in-flight pairing-code rollback save is outstanding', async () => {
	const rig = makeRig()
	rig.script = (node) => {
		// The companion-hello query is never answered: the request
		// stays in flight until end() rejects the pending query.
		if (findDescendant(node, 'link_code_companion_reg')) {
			return undefined
		}

		return node
	}
	class SlowStore extends MemoryCredsStore {
		constructor() {
			super()
			this.delayMs = 0
		}

		async save(creds) {
			if (this.delayMs > 0) {
				await sleep(this.delayMs)
			}

			await super.save(creds)
		}
	}
	const store = new SlowStore()
	const { client } = makeClient(rig, {
		pairingMode: 'code',
		credsStore: store,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		store.delayMs = 300
		const request = client.requestPairingCode('628123456789', 'ABCD1234')
		const requestAssertion = assert.rejects(request, (err) => err.name === 'SessionError')
		await sleep(30)

		let endResolved = false
		const endPromise = client.end().then(() => {
			endResolved = true
		})
		await sleep(60)
		assert.equal(endResolved, false, 'end() must wait for the in-flight rollback save (300 ms) to land')
		await endPromise
		await requestAssertion
		assert.equal(endResolved, true)

		// A successor client saving registered credentials to the same
		// store after end() must not be overwritten by the stale
		// rollback: it already landed, before end() returned.
		store.delayMs = 0
		await store.save(normalizeCredentials(registeredRaw()))
		await sleep(50)
		const loaded = await store.load()
		assert.equal(loaded.me?.id, '6212345@s.whatsapp.net', 'successor credentials survive — no late rollback clobber')
	} finally {
		await client.end()
	}
})

// ---- HB-567 facet 3: end() mid-handshake spends no budget -------------------

test('HB-567 add.3 (facet 3): end() during the handshake does not spend pairing attempt budget', async () => {
	const rig = makeRig()
	rig.holdHello = true
	const store = new MemoryCredsStore()
	for (let cycle = 0; cycle < 5; cycle += 1) {
		const { client } = makeClient(rig, {
			credsStore: store,
			initialCreds: registeredRaw(),
			reconnect: { enabled: false }
		})
		const connectPromise = client.connect()
		connectPromise.catch(() => {})
		await waitFor(() => client.session.state() === 'handshake')
		await client.end()
		await flush()
	}

	const window = await store.loadPairingWindow()
	assert.ok(!window || window.attempts === 0, `host aborts must not be charged, got window ${JSON.stringify(window)}`)

	// A sixth fresh client on the same store must NOT be refused
	// with attempts-exhausted.
	const { client: sixth } = makeClient(rig, {
		credsStore: store,
		initialCreds: registeredRaw(),
		reconnect: { enabled: false }
	})
	let sixthError
	const sixthPromise = sixth.connect()
	sixthPromise.catch((err) => {
		sixthError = err
	})
	await sleep(120)
	assert.ok(
		!(sixthError && sixthError.code === 'session/attempts-exhausted'),
		'the sixth client must not inherit a budget spent by host aborts'
	)
	await sixth.end()
})

test('HB-567 add.3 (facet 3) control: a genuine handshake failure still spends one attempt', async () => {
	const rig = makeRig()
	rig.holdHello = true
	const store = new MemoryCredsStore()
	const { client } = makeClient(rig, {
		credsStore: store,
		initialCreds: registeredRaw(),
		connectTimeoutMs: 60,
		reconnect: { enabled: false }
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.name === 'SessionError' && err.code === 'session/handshake-timeout'
		)
		await flush()
		const window = await store.loadPairingWindow()
		assert.equal(window?.attempts, 1, 'a real attempt failure is charged exactly once')
	} finally {
		await client.end()
	}
})

// ---- HB-748 / HB-767 / HB-771: never-settling host ports --------------------

test('HB-748: a never-settling fetchLatestVersion degrades to the bundled floor instead of hanging connect()', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, {
		initialCreds: registeredRaw(),
		fetchLatestVersion: () => new Promise(() => {}),
		credsLoadTimeoutMs: 60,
		connectTimeoutMs: 2000,
		reconnect: { enabled: false }
	})
	try {
		const outcome = await Promise.race([
			client.connect().then(() => 'connected'),
			sleep(3000).then(() => 'TIMEOUT')
		])
		assert.equal(outcome, 'connected', 'connect() must complete on the floor version when resolution never settles')
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end()
	}
})

test('HB-767: a never-settling ownPreKeyBundle fails connect() with a structured timeout', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, {
		// HB-789 add. 4: full provider surface; only the wedged bundle is the rig's.
		signalProvider: stubSignalProvider({ ownPreKeyBundle: () => new Promise(() => {}) }),
		connectTimeoutMs: 80,
		reconnect: { enabled: false }
	})
	try {
		const outcome = await Promise.race([
			client.connect().then(
				() => 'resolved',
				(err) => err
			),
			sleep(3000).then(() => 'TIMEOUT')
		])
		assert.notEqual(outcome, 'TIMEOUT', 'connect() must not hang on a wedged signal provider')
		assert.notEqual(outcome, 'resolved')
		assert.equal(outcome.name, 'SessionError')
		assert.equal(outcome.code, 'session/prekey-bundle-timeout')
	} finally {
		await client.end()
	}
})

test('HB-771: a never-settling transport.connect() fails connect() with a structured timeout', async () => {
	const rig = makeRig()
	class HangingTransport extends FakeTransport {
		async connect() {
			await new Promise(() => {})
		}
	}
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		connectTimeoutMs: 80,
		reconnect: { enabled: false },
		transportFactory: () => {
			holder.transport = new HangingTransport(rig)
			return holder.transport
		}
	})
	try {
		const outcome = await Promise.race([
			client.connect().then(
				() => 'resolved',
				(err) => err
			),
			sleep(3000).then(() => 'TIMEOUT')
		])
		assert.notEqual(outcome, 'TIMEOUT', 'connect() must not hang on a wedged transport')
		assert.notEqual(outcome, 'resolved')
		assert.equal(outcome.name, 'TransportError')
		assert.equal(outcome.code, 'transport/connect-timeout')
	} finally {
		await client.end()
	}
})

// ---- HB-721 add.1: registered reconnect — version + budget -----------------

test('HB-721 add.1: a registered client re-resolves the wire version on reconnect after a drop', async () => {
	const rig = makeRig()
	let fetchCalls = 0
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => {
			fetchCalls += 1
			return [2, 3000, 2000000000 + fetchCalls]
		},
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.equal(fetchCalls, 1)
		holder.transport.drop()
		await waitFor(() => rig.connectCount >= 2 && client.session.state() === 'registered')
		assert.ok(fetchCalls >= 2, `the reconnect must re-resolve the version, got ${fetchCalls} fetch call(s)`)
	} finally {
		await client.end()
	}
})

test('HB-721 add.1: a registered reconnect loop burns the attempt budget and reaches failed, so resetPairing() is reachable', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		connectTimeoutMs: 100,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// Every reconnect from here fails the handshake (hello held).
		rig.holdHello = true
		holder.transport.drop()
		await waitFor(() => client.session.state() === 'failed', 8000)
		assert.doesNotThrow(() => client.resetPairing())
		assert.equal(client.session.state(), 'idle')
	} finally {
		await client.end()
	}
})

// ---- HB-749: decodeNode interop retry amplification -------------------------

const hb749StrBytes = (s) => {
	const b = new TextEncoder().encode(s)
	return [252, b.length, ...b]
}

const hb749InteropValue = (user) => {
	const u = new TextEncoder().encode(user)
	// INTEROP_JID tag, user string, device u16, integrator u16, then NO
	// server bytes: the greedy server read hits the next child's tag,
	// throws and rewinds — the value parses server-less on every
	// attempt and the frame fails only on the trailing byte.
	return [245, 252, u.length, ...u, 0, 1, 0, 2]
}

const hb749BuildFrame = (useInterop, trailing) => {
	const N_CHILDREN = 4000
	const N_INTEROP = 32
	const out = [0]
	out.push(248, 6, ...hb749StrBytes('message'))
	out.push(...hb749StrBytes('from'), ...hb749StrBytes('628111@s.whatsapp.net'))
	out.push(...hb749StrBytes('id'), ...hb749StrBytes('FRAME-1'))
	out.push(249, (N_CHILDREN >> 8) & 0xff, N_CHILDREN & 0xff)
	for (let i = 0; i < N_CHILDREN; i += 1) {
		const tail = i >= N_CHILDREN - N_INTEROP
		if (!tail) {
			out.push(248, 1, ...hb749StrBytes('c'))
		} else if (useInterop) {
			out.push(248, 3, ...hb749StrBytes('c'), ...hb749StrBytes('k'), ...hb749InteropValue(`12345${i}`))
		} else {
			out.push(248, 3, ...hb749StrBytes('c'), ...hb749StrBytes('k'), 250, ...hb749StrBytes(`12345${i}`), ...hb749StrBytes('s.whatsapp.net'))
		}
	}

	if (trailing) {
		out.push(0xff)
	}

	return new Uint8Array(out)
}

const hb749TimeDecode = (frame, reps) => {
	const t0 = performance.now()
	let code = ''
	for (let i = 0; i < reps; i += 1) {
		try {
			decodeNode(frame)
			code = 'no-throw'
		} catch (err) {
			code = err?.code ?? String(err)
		}
	}

	return { ms: performance.now() - t0, code }
}

test('HB-749: an interop-unrelated decode error is not retried 32 times — no parse amplification', () => {
	const frameA = hb749BuildFrame(true, true)
	const frameB = hb749BuildFrame(false, true)
	const valid = hb749BuildFrame(true, false)
	const decodedValid = decodeNode(valid)
	assert.equal(decodedValid.tag, 'message')
	assert.equal(decodedValid.content.length, 4000, 'the valid interop frame still decodes in one pass')

	const a = hb749TimeDecode(frameA, 3)
	const b = hb749TimeDecode(frameB, 3)
	assert.equal(a.code, 'codec/trailing-bytes')
	assert.equal(b.code, 'codec/trailing-bytes')
	assert.ok(
		a.ms < Math.max(b.ms * 8, b.ms + 250),
		`interop frame decode (${a.ms.toFixed(1)}ms) must stay near the no-interop cost (${b.ms.toFixed(1)}ms), not ~25x it`
	)
})

test('HB-749 control: the interop retry still rescues a frame whose greedy server read was wrong', () => {
	// Server-less INTEROP_JID followed by another attribute: the greedy
	// read consumes the next key as the "server", the parse fails, and
	// only the server-less retry decodes both attributes.
	const interopHead = [245, 255, 130, 0x12, 0x3f, 0, 5, 0, 7]
	const frame = new Uint8Array([0, 248, 5, 252, 1, 97, 252, 1, 106, ...interopHead, 252, 1, 107, 109])
	const node = decodeNode(frame)
	assert.equal(node.attrs.j, '7-123:5@interop')
	assert.equal(node.attrs.k, 'query')
})

// ---- HB-750 family ----------------------------------------------------------

class DelayStore extends MemoryCredsStore {
	constructor() {
		super()
		this.delayMs = 0
	}

	async save(creds) {
		if (this.delayMs > 0) {
			await sleep(this.delayMs)
		}

		await super.save(creds)
	}
}

test('HB-750: a transport drop mid-save of completePairing does not discard the completion', async () => {
	const rig = makeRig()
	companionHelloScript(rig)
	const store = new DelayStore()
	const { client, holder } = makeClient(rig, {
		pairingMode: 'code',
		credsStore: store,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const credsEvents = []
	client.events.on('creds', (payload) => credsEvents.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		await client.requestPairingCode('628123456789', 'ABCD1234')

		store.delayMs = 500
		const completion = client.completePairing(registeredRaw())
		await sleep(60)
		assert.equal(client.session.state(), 'validating')
		holder.transport.drop()
		await waitFor(() => client.session.state() === 'registered')
		// Pre-fix this rejected with session/client-closed even though
		// the client had in fact registered via the reconnect.
		await completion
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.creds()?.me?.id, '6212345@s.whatsapp.net')
		assert.ok(credsEvents.length >= 1, 'the creds event fires for the completed pairing')
		assert.equal(await client.cancelPairingCode(), false, 'no pending pairing remains for the expiry to roll back')
		const stored = await store.load()
		assert.equal(stored?.me?.id, '6212345@s.whatsapp.net')
	} finally {
		store.delayMs = 0
		await client.end()
	}
})

test('HB-750 addendum: a failed completePairing save followed by a drop — the reconnect persists before promoting', async () => {
	const rig = makeRig()
	companionHelloScript(rig)
	class FailSecondSaveStore extends MemoryCredsStore {
		constructor() {
			super()
			this.saveCalls = 0
		}

		async save(creds) {
			this.saveCalls += 1
			if (this.saveCalls === 2) {
				throw new Error('store boom')
			}

			await super.save(creds)
		}
	}
	const store = new FailSecondSaveStore()
	const { client, holder } = makeClient(rig, {
		pairingMode: 'code',
		credsStore: store,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const credsEvents = []
	client.events.on('creds', (payload) => credsEvents.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		await client.requestPairingCode('628123456789', 'ABCD1234')
		// Save #1 was the provisional persist; save #2 (completePairing) fails.
		await assert.rejects(
			() => client.completePairing(registeredRaw()),
			(err) => err.name === 'SessionError' && err.code === 'session/creds-save-failed'
		)
		assert.equal(client.session.state(), 'validating')

		holder.transport.drop()
		await waitFor(() => client.session.state() === 'registered')
		await flush()
		const stored = await store.load()
		assert.equal(
			stored?.me?.id,
			'6212345@s.whatsapp.net',
			'the promoted registration must be persisted — not the provisional placeholder that was in the store'
		)
		assert.ok(credsEvents.length >= 1, 'the creds event fires once the promotion persists the registration')
		assert.equal(client.creds()?.me?.id, '6212345@s.whatsapp.net')
	} finally {
		await client.end()
	}
})

test('HB-750 add.2: the pending pairing is cleared before the completion save starts, so a mid-save cancel/expiry cannot roll back', async () => {
	const rig = makeRig()
	companionHelloScript(rig)
	const store = new DelayStore()
	const { client } = makeClient(rig, {
		pairingMode: 'code',
		credsStore: store,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		await client.requestPairingCode('628123456789', 'ABCD1234')

		store.delayMs = 400
		const completion = client.completePairing(registeredRaw())
		await sleep(50)
		assert.equal(client.session.state(), 'validating')
		// While the completion save is in flight the pending state is
		// already over: a cancel here finds nothing (pre-fix it rolled
		// the credentials back to the pre-request snapshot mid-save).
		assert.equal(await client.cancelPairingCode(), false)
		await completion
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.creds()?.me?.id, '6212345@s.whatsapp.net', 'the registered creds survive — no mid-save rollback')
		const stored = await store.load()
		assert.equal(stored?.me?.id, '6212345@s.whatsapp.net')
	} finally {
		store.delayMs = 0
		await client.end()
	}
})

// ---- HB-527 add.2: partialFrameTimeoutMs reaches the default transport -----

test('HB-527 add.2: the configured partialFrameTimeoutMs is plumbed to the default WsTransport, not capped at its 30s default', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const sockets = new Set()
	wss.on('connection', (socket) => {
		sockets.add(socket)
		socket.on('close', () => sockets.delete(socket))
		socket.on('message', () => {
			// One partial frame: a 3-byte header claiming 20 bytes,
			// only 2 payload bytes — both deadline layers must arm.
			socket.send(new Uint8Array([0, 0, 20, 1, 2]))
		})
	})
	const url = `ws://127.0.0.1:${wss.address().port}`

	const realSetTimeout = globalThis.setTimeout
	const recordedDelays = []
	globalThis.setTimeout = (fn, ms, ...args) => {
		recordedDelays.push(ms)
		return realSetTimeout(fn, ms, ...args)
	}
	const realSleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
	const rig = makeRig()
	const client = createClient({
		url,
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		partialFrameTimeoutMs: 120_000,
		connectTimeoutMs: 4000,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		const connectPromise = client.connect()
		connectPromise.catch(() => {})
		const deadline = Date.now() + 4000
		let armed = 0
		while (Date.now() < deadline) {
			armed = recordedDelays.filter((ms) => ms === 120_000).length
			if (armed >= 2) {
				break
			}

			await realSleep(20)
		}

		assert.ok(
			armed >= 2,
			`both deadline layers (reassembler + default transport) must arm at the configured 120000ms, got ${armed} timer(s) at that delay`
		)
	} finally {
		globalThis.setTimeout = realSetTimeout
		await client.end()
		for (const socket of sockets) {
			socket.terminate()
		}

		await new Promise((resolve) => wss.close(resolve))
	}
})

// ---- HB-732: pairing-window write ordering ----------------------------------

test('HB-732: persistPairingWindow writes are chained per client and land in issue order', async () => {
	const rig = makeRig()
	rig.holdHello = true
	const landed = []
	let storedWindow
	let writeCalls = 0
	// A raw async store WITHOUT its own serialization or monotonic
	// guard: the first window write is slow, later writes are fast —
	// unchained, write #1 lands last and refunds an attempt.
	const store = {
		async load() {
			return undefined
		},
		async save() {},
		async loadPairingWindow() {
			return storedWindow ? { ...storedWindow } : undefined
		},
		async savePairingWindow(window) {
			writeCalls += 1
			if (writeCalls === 1) {
				await sleep(250)
			}

			storedWindow = { ...window }
			landed.push(window.attempts)
		}
	}
	const { client } = makeClient(rig, {
		credsStore: store,
		initialCreds: registeredRaw(),
		connectTimeoutMs: 80,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.code === 'session/handshake-timeout'
		)
		await waitFor(() => landed.length >= 2, 6000)
		const sorted = [...landed].sort((x, y) => x - y)
		assert.deepEqual(landed, sorted, `window writes must land in issue order, landed ${JSON.stringify(landed)}`)
		assert.equal(storedWindow.attempts, landed[landed.length - 1], 'the stored window is the newest write, not a stale one')
	} finally {
		await client.end()
	}
})

test('HB-732: MemoryCredsStore.savePairingWindow rejects stale writes with its monotonic guard', async () => {
	const store = new MemoryCredsStore()
	await store.savePairingWindow({ attempts: 2, windowStartedAt: 1000 })
	// Same window, lower count: stale.
	await store.savePairingWindow({ attempts: 1, windowStartedAt: 1000 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 2, windowStartedAt: 1000 })
	// Older window entirely: stale.
	await store.savePairingWindow({ attempts: 5, windowStartedAt: 500 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 2, windowStartedAt: 1000 })
	// The cleared state (reset/validation) is never stale.
	await store.savePairingWindow({ attempts: 0, windowStartedAt: 0 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 0, windowStartedAt: 0 })
	// A newer window applies normally.
	await store.savePairingWindow({ attempts: 1, windowStartedAt: 2000 })
	assert.deepEqual(await store.loadPairingWindow(), { attempts: 1, windowStartedAt: 2000 })
})

// ---- HB-733: default provider identity is seeded from the creds -------------

test('HB-733: the default signal provider identity and registrationId come from the loaded creds', async () => {
	const rig = makeRig()
	const raw = registeredRaw()
	const { client } = makeClient(rig, { initialCreds: raw })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const pair = await client.session.signal.identityKeyPair()
		assert.equal(pair.publicKey.length, 33)
		assert.equal(pair.publicKey[0], 0x05)
		assert.deepEqual(
			Buffer.from(pair.publicKey.subarray(1)),
			Buffer.from(raw.identityKey.public),
			'the provider identity must be the creds identity (0x05-prefixed), not a self-generated one'
		)
		assert.deepEqual(Buffer.from(pair.privateKey), Buffer.from(raw.identityKey.private))
		assert.equal(await client.session.signal.registrationId(), raw.registrationId)
	} finally {
		await client.end()
	}
})

test('HB-733: fresh first-pairing creds also seed the default provider identity', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, {})
	try {
		await client.connect()
		const creds = client.creds()
		assert.ok(creds, 'fresh creds were generated at load')
		const pair = await client.session.signal.identityKeyPair()
		assert.deepEqual(Buffer.from(pair.publicKey.subarray(1)), Buffer.from(creds.identityKey.publicKey))
		assert.equal(await client.session.signal.registrationId(), creds.registrationId)
	} finally {
		await client.end()
	}
})

// ---- S-1850: survey sites — null options must fail structured --------------

test('S-1850: new PairingMachine(null) throws a structured SessionError, not a raw TypeError', () => {
	assert.throws(
		() => new PairingMachine(null),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-config' && !(err instanceof TypeError)
	)
	// Controls: omitted and empty options construct normally.
	assert.equal(new PairingMachine().state, 'idle')
	assert.equal(new PairingMachine({}).state, 'idle')
})

test('S-1850: new FrameReassembler(null) throws a structured SessionError, not a raw TypeError', () => {
	assert.throws(
		() => new FrameReassembler(null),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-frame-options' && !(err instanceof TypeError)
	)
	// Controls: omitted and empty options construct normally.
	assert.equal(new FrameReassembler().partialTimeoutPending, false)
	assert.equal(new FrameReassembler({}).partialTimeoutPending, false)
})

test('S-1850: new NoiseInitiator(null) and new NoiseResponder(null) throw structured SessionErrors', () => {
	assert.throws(
		() => new NoiseInitiator(null),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-noise-options' && !(err instanceof TypeError)
	)
	assert.throws(
		() => new NoiseResponder(null),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-noise-options' && !(err instanceof TypeError)
	)
	assert.throws(
		() => new NoiseInitiator(undefined),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-noise-options'
	)
	assert.throws(
		() => new NoiseResponder(undefined),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-noise-options'
	)
})
