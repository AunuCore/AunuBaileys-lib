// fix307-e-client.test.mjs — Batch E regression tests: the client
// facade (src/client/client.ts) and the provider re-seed
// (src/signal/engine-provider.ts, HB-820).
//
// HB-845: createClient accepted any credsStore shape — {} or
//   'not-a-store' passed construction and connect() rejected with
//   a raw TypeError `this.credsStore.load is not a function`.
// HB-812: onTransportClosed called released.dispose() unguarded —
//   a host dispose that threw aborted the rest of the close path
//   (no 'close' event, pending query never rejected, no
//   transport-lost transition, no reconnect).
// HB-813: the frame loop kept going after a decrypt failure and
//   every failed frame called transport.close() again — 2000
//   garbage frames in one chunk produced 2001 close() calls plus
//   a MaxListenersExceededWarning.
// HB-827: a transport drop DURING the recovery save of
//   unpersistedRegistration did not stop the promotion — the
//   machine rose to registered and emitted 'creds' + 'open' over
//   a dead transport.
// HB-827 add. 1: end() DURING the same recovery save let the
//   'creds' event fire AFTER 'close', and the resulting
//   session/illegal-transition was swallowed.
// HB-820: completePairing with an identityKey different from the
//   load-time creds never re-seeded the client's signal provider —
//   the provider kept the load-time identity and registrationId,
//   so the published bundle was signed by the old identity while
//   the handshake advertised the new one.
// HB-846: an injected ownPreKeyBundle that never settled wedged
//   the pre-key pipeline forever — 0 prekeys.upload events and a
//   rotateSignedPreKey() that hung even after end().
//
// Fully offline, against the scripted fake Transport whose server
// side is the real NoiseResponder (the client.test.mjs rig shape).

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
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
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

/**
 * Fake Transport with counters. close() counts every call and
 * defers the close event to a microtask — like a real socket
 * transport, whose close event never lands synchronously inside
 * the frame loop that triggered it (that asynchrony is exactly
 * what let HB-813 amplify one chunk into N close calls).
 */
class FakeTransport {
	constructor(rig, stats = {}) {
		this.rig = rig
		this.stats = stats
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
		this.closeEventFired = false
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

	/** Push raw bytes from the "server" straight into the client's data handlers. */
	deliverRaw(bytes) {
		this.deliver(bytes)
	}

	async close() {
		this.stats.closeCalls = (this.stats.closeCalls ?? 0) + 1
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		queueMicrotask(() => {
			if (this.closeEventFired) {
				return
			}

			this.closeEventFired = true
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		})
	}

	/** A server-side drop: the close event lands synchronously, marked unexpected. */
	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1006, reason: 'gone', unexpected: true })
		}
	}

	dispose() {
		this.stats.disposeCalls = (this.stats.disposeCalls ?? 0) + 1
		if (this.stats.disposeThrows) {
			throw new Error('boom-dispose')
		}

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
	const holder = { transport: undefined, stats: {} }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new FakeTransport(rig, holder.stats)
			return holder.transport
		},
		reconnect: { enabled: true, backoff: { baseMs: 20, factor: 1, maxMs: 50 } },
		...extra
	})
	return { client, holder }
}

// HB-827 CI flake: the recovery save is held on a bare promise and
// the client's end() quiescence bound timer is unref'd (by design —
// shutdown must not keep a host process alive), so while end()
// waits out that bound NOTHING ref'd may remain in this process
// and node:test cancels the pending test ('Promise resolution is
// still pending but the event loop has already resolved'), taking
// every later test in the file with it. The harness therefore
// holds one ref'd interval across the HB-827 tests; it changes no
// assertion, only keeps the loop alive like a real host would.
const keepEventLoopAlive = () => {
	const timer = setInterval(() => {}, 25)
	// Self-limiting: a leaked keep-alive (setup threw before the
	// finally could stop it) must not wedge the test process.
	const stopper = setTimeout(() => clearInterval(timer), 30000)
	stopper.unref?.()
	return () => {
		clearInterval(timer)
		clearTimeout(stopper)
	}
}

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

const hasCode = (code) => (err) => err && err.code === code && !(err instanceof TypeError)

// ---- HB-845 -----------------------------------------------------------------

test('HB-845: createClient rejects a shapeless credsStore at construction', () => {
	for (const bad of [{}, { load: 'x' }, { save: async () => {} }, 'not-a-store', 42]) {
		assert.throws(() => createClient({ url: 'ws://rig.invalid', credsStore: bad }), hasCode('config/invalid-creds-store'))
	}

	// Controls: no store (the default) and a shape-valid store construct.
	assert.ok(createClient({ url: 'ws://rig.invalid' }))
	assert.ok(createClient({ url: 'ws://rig.invalid', credsStore: new MemoryCredsStore() }))
})

// ---- HB-812 -----------------------------------------------------------------

test('HB-812: a throwing transport dispose does not abort the close path', async () => {
	const rig = makeRig()
	// The rig swallows this one query (no reply), so it is still
	// pending when the transport drops — that is the point of the
	// test; every other stanza is echoed as usual.
	rig.script = (node) => (node.attrs?.xmlns === 'test' ? undefined : node)
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	holder.stats.disposeThrows = true
	let closeEvents = 0
	const connectionEvents = []
	client.events.on('close', () => {
		closeEvents += 1
	})
	client.events.on('connection', (info) => connectionEvents.push(info.state))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		let querySettled = 'pending'
		const query = client.session.query(
			{ tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'test' }, content: [] },
			8000
		)
		query.then(
			() => {
				querySettled = 'resolved'
			},
			(err) => {
				querySettled = `rejected:${err instanceof Error ? err.code ?? err.message : String(err)}`
			}
		)
		await sleep(50)
		holder.transport.drop()
		await sleep(100)
		assert.equal(closeEvents, 1, 'the close event must still fire')
		assert.equal(querySettled, 'rejected:session/transport-closed', 'the pending query must still be rejected')
		// The reconnect must have been scheduled and landed.
		await waitFor(() => client.session.state() === 'registered' && rig.connectCount >= 2)
		assert.equal(holder.stats.disposeCalls >= 1, true)
		assert.ok(connectionEvents.includes('reconnecting'), 'the reconnect must have been scheduled')
	} finally {
		await client.end()
	}
})

test('HB-812 control: a healthy dispose runs the same close path', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	let closeEvents = 0
	client.events.on('close', () => {
		closeEvents += 1
	})
	try {
		await client.connect()
		holder.transport.drop()
		await waitFor(() => client.session.state() === 'registered' && rig.connectCount >= 2)
		assert.equal(closeEvents, 1)
	} finally {
		await client.end()
	}
})

// ---- HB-813 -----------------------------------------------------------------

test('HB-813: one chunk of 2000 garbage frames closes the transport at most twice', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	let closeEvents = 0
	client.events.on('close', () => {
		closeEvents += 1
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const garbage = holder.transport
		const stats = holder.stats
		const parts = []
		for (let i = 0; i < 2000; i += 1) {
			parts.push(frameMessage(Uint8Array.of(0x41)))
		}

		garbage.deliverRaw(Buffer.concat(parts))
		await sleep(300)
		assert.ok((stats.closeCalls ?? 0) <= 2, `2000 garbage frames must not amplify close(): got ${stats.closeCalls}`)
		assert.equal(closeEvents, 1, 'exactly one close event')
	} finally {
		await client.end()
	}
})

test('HB-813 control: one garbage frame still closes exactly once (plus the attempt cleanup)', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const garbage = holder.transport
		const stats = holder.stats
		garbage.deliverRaw(frameMessage(Uint8Array.of(0x41)))
		await sleep(200)
		assert.ok((stats.closeCalls ?? 0) <= 2, `one garbage frame must close at most twice, got ${stats.closeCalls}`)
		assert.equal(client.session.state(), 'registered', 'the reconnect must recover the session')
	} finally {
		await client.end()
	}
})

// ---- HB-827 + add. 1 ---------------------------------------------------------

/** A creds store whose saves can fail once, then be held, then succeed. */
class ControlledStore {
	constructor() {
		this.saved = undefined
		this.saveCalls = 0
		this.held = []
		this.mode = 'fail-once'
	}

	async load() {
		return this.saved
	}

	async save(creds) {
		this.saveCalls += 1
		if (this.mode === 'fail-once' && this.saveCalls === 1) {
			throw new Error('rig save failed')
		}

		if (this.mode === 'hold') {
			await new Promise((resolve) => this.held.push(resolve))
		}

		this.saved = creds
	}

	releaseHeld() {
		for (const resolve of this.held.splice(0)) {
			resolve()
		}
	}
}

/** Drive a client to the unpersisted-registration state (HB-750 addendum), then hold its recovery save. */
const reachHeldRecoverySave = async () => {
	const rig = makeRig()
	const store = new ControlledStore()
	const { client, holder } = makeClient(rig, { credsStore: store })
	const credsEvents = []
	const openEvents = []
	client.events.on('creds', () => credsEvents.push(Date.now()))
	client.events.on('connection', (info) => {
		if (info.state === 'open') {
			openEvents.push(Date.now())
		}
	})
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	client.supplyChallenge({ kind: 'qr', value: 'QR-CHALLENGE-1' })
	await assert.rejects(
		() => client.completePairing(registeredRaw()),
		(err) => err && err.code === 'session/creds-save-failed'
	)
	assert.equal(client.session.state(), 'validating')
	// Drop transport #1: the reconnect must reach the recovery save.
	store.mode = 'hold'
	holder.transport.drop()
	await waitFor(() => store.saveCalls >= 2, 3000)
	return { rig, store, client, holder, credsEvents, openEvents }
}

test('HB-827: a transport drop during the recovery save must not promote over the dead transport', async () => {
	const stopKeepAlive = keepEventLoopAlive()
	const { rig, store, client, holder, credsEvents, openEvents } = await reachHeldRecoverySave()
	try {
		// Drop transport #2 while the recovery save is still held.
		holder.transport.drop()
		await sleep(50)
		store.mode = 'ok'
		store.releaseHeld()
		// The legitimate recovery lands on the next attempt: exactly
		// one 'creds' and exactly one further 'open' — the dead
		// attempt must contribute neither.
		await waitFor(() => client.session.state() === 'registered', 3000)
		assert.equal(credsEvents.length, 1, `exactly one creds event must fire, got ${credsEvents.length}`)
		assert.equal(openEvents.length, 2, `exactly two open events (first connect + recovery) must fire, got ${openEvents.length}`)
		assert.equal(rig.connectCount >= 3, true)
	} finally {
		await client.end()
		stopKeepAlive()
	}
})

test('HB-827 add. 1: end() during the recovery save must not emit creds after close', async () => {
	const stopKeepAlive = keepEventLoopAlive()
	const { store, client, holder, credsEvents } = await reachHeldRecoverySave()
	let closeSeen = false
	let credsAfterClose = 0
	client.events.on('close', () => {
		closeSeen = true
	})
	// Count creds events that arrive after the close event.
	const originalPush = credsEvents.push.bind(credsEvents)
	credsEvents.push = (...args) => {
		if (closeSeen) {
			credsAfterClose += 1
		}

		return originalPush(...args)
	}
	try {
		await client.end()
		assert.equal(client.session.state(), 'closed')
		assert.equal(closeSeen, true)
		store.mode = 'ok'
		store.releaseHeld()
		await sleep(150)
		assert.equal(credsEvents.length, 0, 'no creds event may fire at all')
		assert.equal(credsAfterClose, 0, 'no creds event may fire after close')
	} finally {
		await client.end()
		stopKeepAlive()
	}
})

// ---- HB-820 -----------------------------------------------------------------

test('HB-820: completePairing with a different identityKey re-seeds the signal provider', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		client.supplyChallenge({ kind: 'qr', value: 'QR-CHALLENGE-1' })
		const raw = registeredRaw()
		await client.completePairing(raw)
		assert.equal(client.session.state(), 'registered')
		// The provider must now hold the pairing identity, not the
		// load-time one the client generated for the fresh session.
		const pair = await client.signal.identityKeyPair()
		assert.deepEqual(Buffer.from(pair.publicKey.subarray(1)), Buffer.from(raw.identityKey.public))
		assert.deepEqual(Buffer.from(pair.privateKey), Buffer.from(raw.identityKey.private))
		assert.equal(await client.signal.registrationId(), 4242)
		// The bundle must resolve — its signed pre-key is minted
		// under the new identity, so the provider's own signature
		// check (HB-577 add. 2) passes.
		const bundle = await client.signal.ownPreKeyBundle({ oneTimeCount: 0 })
		assert.equal(bundle.signedPreKey.keyId, 2, 'the re-seed must mint a fresh signed pre-key under the new identity')
	} finally {
		await client.end()
	}
})

test('HB-820: reseedIdentity is a no-op for an identical seed and replaces for a different one', async () => {
	const { generateX25519KeyPair: gen } = await import('../dist/esm/kernel/session/index.js')
	const keyA = gen()
	const keyB = gen()
	const seedOf = (key, registrationId) => ({
		identity: {
			publicKey: Buffer.concat([Buffer.from([0x05]), Buffer.from(key.publicKey)]),
			privateKey: Buffer.from(key.privateKey)
		},
		registrationId
	})
	const provider = new EngineSignalProvider()
	await provider.seedIdentity(seedOf(keyA, 1111))
	const first = await provider.identityKeyPair()
	assert.deepEqual(Buffer.from(first.publicKey), Buffer.from(seedOf(keyA, 1111).identity.publicKey))
	const bundleA = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	// Same seed again: nothing moves, not even the signed pre-key id.
	await provider.reseedIdentity(seedOf(keyA, 1111))
	const bundleA2 = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundleA2.signedPreKey.keyId, bundleA.signedPreKey.keyId)
	// A different identity replaces it and rotates the signed pre-key.
	await provider.reseedIdentity(seedOf(keyB, 2222))
	const after = await provider.identityKeyPair()
	assert.deepEqual(Buffer.from(after.publicKey), Buffer.from(seedOf(keyB, 2222).identity.publicKey))
	assert.equal(await provider.registrationId(), 2222)
	const bundleB = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.ok(bundleB.signedPreKey.keyId > bundleA.signedPreKey.keyId, 'the signed pre-key must be re-minted under the new identity')
})

// ---- HB-861 -----------------------------------------------------------------

/**
 * HB-861: reseedIdentity left the old signed pre-key records — signed
 * by the replaced identity — stored per id, so generateSignedPreKey(id)
 * threw signal/corrupt-signed-pre-key for every id minted before the
 * reseed (the e2e rig asks for id 1 by name, so e2e (c)/(d)/(e) went
 * red). The reseed must now re-mint those ids under the new identity;
 * a record that is foreign (HB-577 add. 2) must still be refused, and
 * a record that still verifies under the current identity must still
 * be returned unchanged (HB-668/HB-708 idempotency).
 */
const seedOf = (key, registrationId) => ({
	identity: {
		publicKey: Buffer.concat([Buffer.from([0x05]), Buffer.from(key.publicKey)]),
		privateKey: Buffer.from(key.privateKey)
	},
	registrationId
})

test('HB-861: generateSignedPreKey(1) after a reseed returns a record re-minted under the new identity', async () => {
	const keyA = generateX25519KeyPair()
	const keyB = generateX25519KeyPair()
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.seedIdentity(seedOf(keyA, 1111))
	// F1: id 1 minted under the old identity.
	const before = await provider.generateSignedPreKey(1)
	assert.equal(before.keyId, 1)
	await provider.reseedIdentity(seedOf(keyB, 2222))
	// F2: the same id must now resolve — re-minted under the new
	// identity, not refused as corrupt — with fresh key material.
	const after = await provider.generateSignedPreKey(1)
	assert.equal(after.keyId, 1)
	assert.notDeepEqual(
		Buffer.from(after.keyPair.publicKey),
		Buffer.from(before.keyPair.publicKey),
		'the re-minted record must carry fresh key material'
	)
	// F3/F4: the fresh next id and the bundle are untouched.
	const second = await provider.generateSignedPreKey(2)
	assert.equal(second.keyId, 2)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, 2)
	// And the re-minted id 1 verifies against the new identity:
	// asking for it again returns the same record (idempotent).
	const again = await provider.generateSignedPreKey(1)
	assert.deepEqual(Buffer.from(again.keyPair.publicKey), Buffer.from(after.keyPair.publicKey))
})

test('HB-861: a reseed re-mints every older id, not just the current one', async () => {
	const keyA = generateX25519KeyPair()
	const keyB = generateX25519KeyPair()
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.seedIdentity(seedOf(keyA, 1111))
	const first = await provider.generateSignedPreKey(1)
	const second = await provider.generateSignedPreKey(2)
	await provider.reseedIdentity(seedOf(keyB, 2222))
	const firstAfter = await provider.generateSignedPreKey(1)
	const secondAfter = await provider.generateSignedPreKey(2)
	assert.equal(firstAfter.keyId, 1)
	assert.equal(secondAfter.keyId, 2)
	assert.notDeepEqual(Buffer.from(firstAfter.keyPair.publicKey), Buffer.from(first.keyPair.publicKey))
	assert.notDeepEqual(Buffer.from(secondAfter.keyPair.publicKey), Buffer.from(second.keyPair.publicKey))
	// The fresh mint still lands at the next id.
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0 })
	assert.equal(bundle.signedPreKey.keyId, 3)
})

test('HB-861 guard: a record signed by a foreign identity is still refused, not silently healed (HB-577 add. 2)', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	await a.identityKeyPair()
	const foreign = await a.generateSignedPreKey(1)
	const storeB = new InMemorySignalStore()
	// HB-625 addendum 19: the save boundary refuses a
	// foreign-signed record, so inject it at load.
	const foreignRecord = {
		keyId: foreign.keyId,
		keyPair: { publicKey: foreign.keyPair.publicKey, privateKey: foreign.keyPair.privateKey },
		signature: foreign.signature
	}
	const wrappedB = Object.create(storeB)
	// HB-976 heals a divergent store at bootstrap, so the
	// foreign record lands after boot: both consumers then
	// meet it as the stored current record and must refuse.
	let injectForeign = false
	wrappedB.loadSignedPreKey = async (keyId) =>
		injectForeign && (keyId === undefined || keyId === foreignRecord.keyId) ? foreignRecord : storeB.loadSignedPreKey(keyId)
	const b = new EngineSignalProvider(wrappedB)
	await b.identityKeyPair()
	injectForeign = true
	// No reseed happened here: the record is foreign, so both
	// consumers must still refuse it with the corrupt diagnosis.
	await assert.rejects(b.generateSignedPreKey(1), hasCode('signal/corrupt-signed-pre-key'))
	await assert.rejects(b.ownPreKeyBundle({ oneTimeCount: 0 }), hasCode('signal/corrupt-signed-pre-key'))
})

test('HB-861 guard: a record still signed by the current identity is still returned unchanged (HB-668/HB-708)', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.identityKeyPair()
	const minted = await provider.generateSignedPreKey(1)
	const again = await provider.generateSignedPreKey(1)
	assert.equal(again.keyId, minted.keyId)
	assert.deepEqual(Buffer.from(again.keyPair.publicKey), Buffer.from(minted.keyPair.publicKey))
	assert.deepEqual(Buffer.from(again.signature), Buffer.from(minted.signature))
})

// ---- HB-846 -----------------------------------------------------------------

test('HB-846: a never-settling ownPreKeyBundle fails the pre-key pass instead of wedging it forever', async () => {
	const rig = makeRig()
	const provider = new EngineSignalProvider()
	provider.ownPreKeyBundle = () => new Promise(() => {})
	const { client } = makeClient(rig, {
		initialCreds: registeredRaw(),
		signalProvider: provider,
		connectTimeoutMs: 150
	})
	const uploads = []
	client.events.on('prekeys.upload', (info) => uploads.push(info))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await waitFor(() => uploads.some((info) => info.status === 'failed'), 3000)
		assert.equal(uploads[0].code, 'session/prekey-call-timeout')
		// The rotation path must settle too — it queues on the same
		// pass chain the wedged upload used to block forever.
		await assert.doesNotReject(
			Promise.race([client.rotateSignedPreKey(), sleep(3000).then(() => Promise.reject(new Error('rotateSignedPreKey hung')))])
		)
		assert.ok(uploads.length >= 2, 'the rotation failure must also surface on the event channel')
	} finally {
		await client.end()
	}
})

test('HB-846 control: the default provider uploads (or reports sufficient) and rotates cleanly', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	const uploads = []
	client.events.on('prekeys.upload', (info) => uploads.push(info))
	try {
		await client.connect()
		await waitFor(() => uploads.length >= 1, 30000)
		assert.ok(['sufficient', 'uploaded'].includes(uploads[0].status), `unexpected first upload status: ${uploads[0].status}`)
		await client.rotateSignedPreKey()
	} finally {
		await client.end()
	}
})
