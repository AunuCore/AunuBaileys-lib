// fix313-d-client.test.mjs — Batch D regression tests: client /
// pairing lifecycle, creds-save races against end()/dispose().
//
// HB-944: a finishPairing save still in flight when end() ran landed
//   after end() returned and overwrote a successor client's creds in
//   the shared store. performEnd() now awaits the client's underlying
//   creds saves to quiescence.
// HB-944 add. 1: completePairing() STARTED after end() began (machine
//   still awaiting, teardown parked on the transport close) ran its
//   save into the shared store before refusing client-closed. It now
//   refuses up front, before any store write.
// HB-945: composeClientPayload accepted wrong-length key material
//   (only non-empty was checked). It now enforces the exact wire
//   lengths: identity 32, signed pre-key 32/33, signature 64.
// HB-948: a manager save that LOST its timeout race kept writing in
//   the background and landed after dispose() returned, over a
//   successor's creds. dispose() now awaits the underlying saves.
// HB-948 add. 1: the fire-and-forget REPAIR save after a timed-out
//   save landed after dispose()/end() the same way. Repair saves go
//   through the same tracked save path, so the same gate covers them.
// HB-948 add. 2: the client-side facet of HB-948 — a client save that
//   lost its timeout race escaped performEnd() and landed after a
//   successor wrote; the client repair never runs after end(). The
//   performEnd() quiescence gate covers the client chain too.
// HB-949: one savePairingWindow that never settles wedged the whole
//   serialized pairing-window write chain forever. Each window write
//   now races the same store budget as every other store path.
// HB-958: a slow-but-in-budget expiry rollback save landed AFTER the
//   next request's provisional save, diverging store from memory.
//   Manager creds saves are now serialized in issue order.
// HB-963: SessionWatchdogService checkIntervalMs had no MAX_TIMER_MS
//   clamp — an interval above Node's timer ceiling overflowed to
//   ~1 ms and hot-spun checkNow(). It is clamped like every other
//   timer owner in the tree.
//
// Every test fails without its fix. The client rig mirrors
// test/fix303-client.test.mjs (FakeTransport + real NoiseResponder,
// fully offline); the manager rig mirrors
// test/fix307-e-pairing-code.test.mjs.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { generateKeyPairSync } from 'node:crypto'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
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

const waitFor = async (condition, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error('waitFor timed out')
}

// CI keepalive: several library timers are deliberately unref'd, so
// while a test awaits only such a timer the event loop may hold no
// ref'd handle. This ref'd interval keeps the loop alive for this
// file only and is cleared by the after() hook below.
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const isSessionCode = (code) => (err) => err && err.name === 'SessionError' && err.code === `session/${code}`

// ---- client rig --------------------------------------------------------------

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
		sync: false,
		holdHello: false,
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

const registeredRaw = (id, registrationId) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId,
		me: { id, name: 'Rig User' }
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

/** A CredsStore whose save #1 parks on a gate; later saves land at once. Landed writes are recorded in landing order. */
class GatedStore extends MemoryCredsStore {
	constructor() {
		super()
		this.saveCalls = 0
		this.landed = []
		this.releaseFirst = undefined
		this.firstGate = new Promise((resolve) => {
			this.releaseFirst = resolve
		})
	}

	async save(creds) {
		this.saveCalls += 1
		if (this.saveCalls === 1) {
			await this.firstGate
		}

		await super.save(creds)
		this.landed.push(creds)
	}
}

// ---- HB-944: finishPairing save in flight vs end() ----------------------------

test('HB-944: end() waits for an in-flight finishPairing save, so it cannot land over a successor', async () => {
	const rig = makeRig()
	const store = new GatedStore()
	const { client } = makeClient(rig, { credsStore: store })
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')

	const completion = client.completePairing(registeredRaw('6281111111111@s.whatsapp.net', 1111))
	// The completion's own post-save guard refuses it once end() has
	// run; that rejection is expected — what matters is WHERE the
	// parked save lands relative to end() and the successor's write.
	const completionSettled = completion.catch((err) => err)
	await waitFor(() => store.saveCalls === 1)

	let endResolved = false
	const ending = client.end().then(() => {
		endResolved = true
	})
	await sleep(50)
	assert.equal(endResolved, false, 'end() must not return while the completion save is still parked')

	store.releaseFirst()
	const completionErr = await completionSettled
	assert.ok(isSessionCode('client-closed')(completionErr), `completion refuses after end(), got ${completionErr}`)
	await ending
	assert.equal(endResolved, true)

	// The successor client takes over the shared store only now.
	await store.save(normalizeCredentials(registeredRaw('6282222222222@s.whatsapp.net', 2222)))
	const loaded = await store.load()
	assert.equal(loaded.me.id, '6282222222222@s.whatsapp.net')
	assert.equal(loaded.registrationId, 2222)
})

// ---- HB-944 add. 1: completePairing started after end() began -----------------

test('HB-944 add. 1: completePairing started after end() began is refused before any store write', async () => {
	const rig = makeRig()
	const store = new GatedStore()
	const { client, holder } = makeClient(rig, { credsStore: store })
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')

	// Park performEnd() on the transport close: the machine is still
	// in an awaiting state and `ended` is already true — the exact
	// teardown window the bug lived in.
	let releaseClose
	const closeGate = new Promise((resolve) => {
		releaseClose = resolve
	})
	const transport = holder.transport
	const originalClose = transport.close.bind(transport)
	transport.close = async () => {
		await closeGate
		await originalClose()
	}

	const ending = client.end()
	await sleep(30)

	await assert.rejects(
		() => client.completePairing(registeredRaw('6281111111111@s.whatsapp.net', 1111)),
		isSessionCode('client-closed')
	)
	assert.equal(store.saveCalls, 0, 'a completion started after end() must not write to the store at all')

	releaseClose()
	await ending

	// No save ever reached the store, so the successor's write is
	// the store's first: open the gate so it lands at once.
	store.releaseFirst()
	await store.save(normalizeCredentials(registeredRaw('6282222222222@s.whatsapp.net', 2222)))
	const loaded = await store.load()
	assert.equal(loaded.me.id, '6282222222222@s.whatsapp.net')
	assert.equal(loaded.registrationId, 2222)
})

// ---- HB-948 add. 2: client save that lost its timeout race vs end() -----------

test('HB-948 add. 2: end() waits for a client save that already lost its timeout race', async () => {
	const rig = makeRig()
	const store = new GatedStore()
	const { client } = makeClient(rig, { credsStore: store, credsLoadTimeoutMs: 60 })
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')

	// The completion save parks past the 60 ms store budget: the
	// race rejects (creds-save-failed) while the underlying store
	// write is still in flight — the HB-948 loser shape, client side.
	await assert.rejects(
		() => client.completePairing(registeredRaw('6281111111111@s.whatsapp.net', 1111)),
		isSessionCode('creds-save-failed')
	)
	assert.equal(store.saveCalls, 1)
	assert.equal(store.landed.length, 0, 'the losing save has not landed yet')

	let endResolved = false
	const ending = client.end().then(() => {
		endResolved = true
	})
	await sleep(50)
	assert.equal(endResolved, false, 'end() must not return while the losing save can still land')

	store.releaseFirst()
	await ending
	assert.equal(store.landed.length, 1, 'the losing save landed BEFORE end() returned')

	await store.save(normalizeCredentials(registeredRaw('6282222222222@s.whatsapp.net', 2222)))
	const loaded = await store.load()
	assert.equal(loaded.me.id, '6282222222222@s.whatsapp.net')
	assert.equal(loaded.registrationId, 2222)
})

// ---- HB-949: a never-settling savePairingWindow wedges the chain --------------

test('HB-949: a savePairingWindow that never settles does not wedge later window writes', async () => {
	const rig = makeRig()
	rig.holdHello = true
	let storedWindow
	let writeCalls = 0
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
				// Wedged store: this write never settles.
				return new Promise(() => {})
			}

			storedWindow = { ...window }
		}
	}
	const { client } = makeClient(rig, {
		credsStore: store,
		initialCreds: registeredRaw('6281234567890@s.whatsapp.net', 4242),
		connectTimeoutMs: 80,
		credsLoadTimeoutMs: 60,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.code === 'session/handshake-timeout'
		)
		await waitFor(() => writeCalls >= 2, 6000)
		assert.ok(storedWindow !== undefined, 'a later window write must land despite the wedged first write')
	} finally {
		await client.end()
	}
})

// ---- manager rig ---------------------------------------------------------------

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so the base64 fixture pairs are genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}
const IDENTITY_PAIR = genuineB64Pair()
const NOISE_PAIR = genuineB64Pair()
const REF = Buffer.from('ref-test-01', 'utf8')

const baseCreds = () =>
	normalizeCredentials({
		identityKey: IDENTITY_PAIR,
		noiseKey: NOISE_PAIR,
		registrationId: 42
	})

const successorCreds = () => {
	const creds = baseCreds()
	creds.registrationId = 3333
	creds.me = { id: '6283333333333@s.whatsapp.net', name: 'Successor' }
	return creds
}

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

/**
 * Manager harness over a scripted store. `saveImpl(creds, callIndex)`
 * decides when each underlying save lands; every LANDING is recorded
 * in `landed` in landing order, and `stored` is the last landed set —
 * the shared store a successor would read.
 */
const makeManagerHarness = ({ saveImpl, saveTimeoutMs = 50, fakeTimers = false } = {}) => {
	let current = baseCreds()
	const landed = []
	let stored
	let saveCalls = 0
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
				saveCalls += 1
				if (saveImpl) {
					await saveImpl(creds, saveCalls)
				}

				landed.push(creds)
				stored = creds
			},
			isRegistered: () => current?.me !== undefined && current?.pairingCode === undefined && current?.registrationId === 3333
		},
		timeoutMs: 60_000,
		saveTimeoutMs,
		...(fakeTimers
			? {
					setTimer: (fn, ms) => {
						const id = ++timerSeq
						timers.set(id, { fn, ms })
						return id
					},
					clearTimer: (id) => {
						timers.delete(id)
					}
				}
			: {})
	})
	return {
		manager,
		landed,
		get stored() {
			return stored
		},
		get creds() {
			return current
		},
		get saveCalls() {
			return saveCalls
		},
		// HB-721 addendum 12: the expiry timer arms with the
		// time remaining in the ref window (the save already
		// spent part of it), so the arm is at most the full
		// timeout rather than exactly it — fire the largest
		// timer at or below the requested bound.
		fireTimerByMs: async (ms) => {
			let bestId
			let bestMs = -1
			for (const [id, entry] of timers) {
				if (entry.ms <= ms && entry.ms > bestMs) {
					bestId = id
					bestMs = entry.ms
				}
			}

			if (bestId === undefined) {
				return false
			}

			const entry = timers.get(bestId)
			timers.delete(bestId)
			entry.fn()
			return true
		}
	}
}

// ---- HB-948: manager save that lost its timeout race vs dispose() --------------

test('HB-948: dispose() waits for a manager save that already lost its timeout race', async () => {
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	const harness = makeManagerHarness({
		saveImpl: async (_creds, callIndex) => {
			if (callIndex === 1) {
				await firstGate
			}
		}
	})
	const { manager } = harness

	// Provisional save #1 parks past the 50 ms budget: the request
	// fails on the race (and rolls back) while save #1 is STILL in
	// flight — there is no race promise left for dispose() to join.
	await assert.rejects(() => manager.requestPairingCode('6281234567890'), isSessionCode('creds-save-failed'))
	// HB-949 add. 1 superseded the old serialization assertion: the
	// chain link for parked save #1 is bounded by the save budget,
	// so the rollback save enters the store (and lands) instead of
	// wedging behind the loser. Dispose must still join save #1.
	assert.equal(harness.saveCalls, 2, 'the rollback save entered the store after the chain bound')
	assert.equal(harness.landed.length, 1, 'the rollback landed; save #1 is still parked')

	let disposeResolved = false
	const disposing = manager.dispose().then(() => {
		disposeResolved = true
	})
	await sleep(40)
	assert.equal(disposeResolved, false, 'dispose() must not return while the losing save can still land')

	releaseFirst()
	await disposing
	assert.equal(disposeResolved, true)
	assert.equal(harness.landed.length, 2, 'the losing provisional save landed BEFORE dispose() returned')

	// The successor writes only after dispose() returned — nothing
	// of the predecessor's may land after this write.
	const successor = successorCreds()
	harness.landed.push(successor)
	assert.equal(harness.landed[harness.landed.length - 1].registrationId, 3333, 'the successor write is the final store state')
})

// ---- HB-948 add. 1: the fire-and-forget repair save vs dispose() ---------------

test('HB-948 add. 1: dispose() waits for the repair save a timed-out save triggered', async () => {
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	let releaseRepair
	const repairGate = new Promise((resolve) => {
		releaseRepair = resolve
	})
	// A wide save budget keeps the dispose quiescence bound
	// (saveTimeoutMs) far past the 40 ms probe below, so the
	// assertion measures the gate, not timer coalescing.
	const harness = makeManagerHarness({
		saveTimeoutMs: 2000,
		saveImpl: async (_creds, callIndex) => {
			if (callIndex === 1) {
				await firstGate
			}

			if (callIndex === 3) {
				// The repair save (after the rollback save #2): park it.
				await repairGate
			}
		}
	})
	const { manager } = harness

	const requesting = manager.requestPairingCode('6281234567890')
	const requestSettled = assert.rejects(requesting, isSessionCode('creds-save-failed'))
	// Let the race time out and the rollback get issued, THEN release
	// the loser: its late landing triggers the repair save.
	await sleep(2200)
	releaseFirst()
	await requestSettled
	await waitFor(() => harness.saveCalls === 3, 2000)

	let disposeResolved = false
	const disposing = manager.dispose().then(() => {
		disposeResolved = true
	})
	await sleep(40)
	assert.equal(disposeResolved, false, 'dispose() must not return while the repair save is still parked')

	releaseRepair()
	await disposing
	assert.equal(disposeResolved, true)
	assert.equal(harness.landed[harness.landed.length - 1].pairingCode, undefined, 'the repair (snapshot) landed before dispose() returned')

	// The successor writes only after dispose() returned.
	const successor = successorCreds()
	harness.landed.push(successor)
	assert.equal(harness.landed[harness.landed.length - 1].registrationId, 3333, 'the successor write is the final store state')
})

// ---- HB-958: slow expiry rollback save vs the next provisional save ------------

test('HB-958: manager creds saves land in issue order — a slow expiry rollback cannot overwrite the next provisional save', async () => {
	const harness = makeManagerHarness({
		fakeTimers: true,
		saveTimeoutMs: 10_000,
		saveImpl: async (creds) => {
			// The rollback save (the pre-request snapshot: no pairing
			// code, no me) is slow but well inside its budget; every
			// other save is immediate.
			if (creds.pairingCode === undefined && creds.me === undefined) {
				await sleep(120)
			}
		}
	})
	const { manager } = harness

	const code1 = await manager.requestPairingCode('6281234567890')
	assert.ok(code1)
	assert.equal(manager.pendingCode, code1)

	// Fire the pending pairing's expiry: the rollback save starts
	// (and will take 120 ms to land).
	assert.equal(await harness.fireTimerByMs(60_000), true)
	await sleep(20)

	// The next request's provisional save is issued while the
	// rollback save is still in flight.
	const code2 = await manager.requestPairingCode('6281234567890')
	assert.ok(code2)
	await sleep(250)

	assert.equal(manager.pendingCode, code2)
	assert.equal(
		harness.stored?.pairingCode,
		code2,
		'the store must converge to the live provisional creds, not the stale rollback snapshot'
	)
	await manager.dispose()
})

// ---- HB-945: composeClientPayload key lengths -----------------------------------

// HB-795 add. 43 (3.0.22): genuine pairs; the hostile facet is
// the identity public key truncated to the stated length, so
// the length gate is what refuses.
const payloadGenuinePair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
		privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
	}
}
const payloadCreds = (identityLength) => {
	const identity = payloadGenuinePair()
	return {
		registrationId: 42,
		identityKey: { publicKey: identity.publicKey.slice(0, identityLength), privateKey: identity.privateKey },
		noiseKey: payloadGenuinePair()
	}
}

const registrationMaterial = (skeyLength, sigLength) => {
	// Batch 3.0.25 amendment (HB-945 add. 2): the composer
	// now also refuses all-zero / low-order public keys, so
	// the control material is a genuine key truncated to
	// the stated length — the length gate stays the facet
	// under test, and the exact-length controls compose.
	const genuine = payloadGenuinePair().publicKey
	const publicKey = new Uint8Array(skeyLength)
	// HB-625 addendum 10: the 33-byte form carries the 0x05
	// type prefix as part of its shape.
	if (skeyLength === 33) {
		publicKey[0] = 0x05
		publicKey.set(genuine, 1)
	} else {
		publicKey.set(genuine.subarray(0, skeyLength))
	}

	return { signedPreKey: { keyId: 7, publicKey, signature: new Uint8Array(sigLength) } }
}

test('HB-945: composeClientPayload rejects wrong-length key material with a structured error', () => {
	// The probe's malformed set: 16 / 16 / 32 — composed silently before the fix.
	assert.throws(() => composeClientPayload(payloadCreds(16), {}, registrationMaterial(16, 32)), isSessionCode('bad-credentials'))
	// Wrong signature length alone is refused too.
	assert.throws(() => composeClientPayload(payloadCreds(32), {}, registrationMaterial(32, 32)), isSessionCode('bad-credentials'))
	// Empty keys stay refused (the pre-existing guard).
	assert.throws(() => composeClientPayload(payloadCreds(0), {}, registrationMaterial(32, 64)), isSessionCode('bad-credentials'))

	// Control: the exact wire lengths compose, and the 33-byte
	// type-prefixed signed pre-key form is accepted.
	const composed = composeClientPayload(payloadCreds(32), {}, registrationMaterial(32, 64))
	// HB-1035 addendum 20: eIdent/eSkeyVal compose in the
	// 33-byte 0x05-prefixed form the server validates.
	assert.equal(composed.devicePairingData.eIdent.length, 33)
	assert.equal(composed.devicePairingData.eSkeyVal.length, 33)
	assert.equal(composed.devicePairingData.eSkeySig.length, 64)
	const material33 = registrationMaterial(33, 64)
	const composed33 = composeClientPayload(payloadCreds(32), {}, material33)
	// The 33-byte type-prefixed input rides verbatim.
	assert.equal(composed33.devicePairingData.eSkeyVal.length, 33)
	assert.deepEqual([...composed33.devicePairingData.eSkeyVal], [...material33.signedPreKey.publicKey], 'the 0x05 type prefix rides verbatim')
})

// ---- HB-963: SessionWatchdogService interval clamp -------------------------------

test('HB-963: a checkIntervalMs above the Node timer ceiling does not hot-spin the watchdog', async () => {
	let probes = 0
	const bus = { emit: () => {} }
	const service = new SessionWatchdogService({
		bus,
		checkIntervalMs: 2_592_000_000, // 30 days — plausible, and above the 2^31-1 ceiling
		quietAfterMs: 60_000,
		isConnected: () => {
			probes += 1
			return true
		},
		isHealthy: () => true
	})
	service.start()
	try {
		await sleep(300)
		assert.equal(probes, 0, `the watchdog must not spin on an overflowed interval (probe ran ${probes} times in 300 ms)`)
	} finally {
		service.dispose()
	}
	assert.equal(service.getState().running, false)
})
