// fix310-c-session.test.mjs — Batch C regression tests for release
// 3.0.10 (socket / pairing / client / session + the reseed family):
// - HB-913: a reseed's identity-bound sweep removes sessions/pins on
//   the peer's own chain, behind in-flight peer operations — a bare
//   removal raced an in-flight session save and the save landing
//   after it resurrected the swept record.
// - HB-913 add. 1: the auth-state adapter's removePreKey /
//   removeSession / removePeerIdentity join their collection chain,
//   like the saves — a bare delete raced an in-flight save of the
//   same record and the save resurrected it.
// - HB-917 + HB-863 add. 1 (one combined reseed design):
//   ensureIdentity() joins an in-flight reseed instead of serving
//   the stale bootstrap memo, and the memo is freed the moment
//   saveIdentity lands.
// - HB-863 add. 2: a signed pre-key rotation in flight across a
//   reseed cannot leave an old-identity record as "current" — the
//   rotation joins the reseed through ensureIdentity and a queued
//   post-reseed heal re-mints on the 'prekeys' chain.
// - HB-863 add. 3: a failed reseed whose ROLLBACK also fails
//   surfaces the rollback failure on the host seam
//   (onStoreFailure), and a retry verifies the stored signed
//   pre-key against the stored identity before early-returning, so
//   the wedged pair heals instead of no-op'ing forever.
// - HB-819 add. 1: rollbackUnlessRegistered re-checks registration
//   AFTER the rollback save lands; a registration that intervened
//   during the save is repaired by persisting the live creds.
// - HB-942: a fresh attempt re-arms BOTH challenge-reissue
//   counters on EITHER handshake-done edge; `begin` between the
//   awaiting states still resets neither (anti-laundering).
// - HB-721 add. 4: a drop of a REGISTERED session spends one
//   attempt, and a handshake revalidation does not refund it —
//   the drop-and-reconnect loop reaches `failed`.
// - HB-927: send() observes every acquired lock handle's
//   `expired` promise immediately, so a multi-form acquisition
//   failure cannot orphan a rejection.
// - HB-937: query() validates node.attrs as a plain record before
//   the spread, rejecting with codec/invalid-attrs.
// - HB-895 add. 3: transport subscriptions are wrapped — a
//   synchronously-throwing subscribe surfaces as
//   session/subscribe-failed.
// - HB-895 add. 4: raw host transport send errors surface as
//   session/send-failed on sendNode, sendNodeTracked and query.
// - HB-895 add. 5: a malformed resolved ownPreKeyBundle is
//   refused with session/prekey-bundle-failed at the handshake,
//   rotation and upload sites.
// - HB-898 add. 2: runHandshake re-validates transport attachment
//   after the early-frame loop — a handler that closed the
//   transport mid-loop fails the attempt instead of zombie-open.
// - HB-899 add. 2: data arriving through a detached transport's
//   surviving handler is a ghost and never reaches the live
//   session (the data-path mirror of add. 1's close guard).
// - HB-926: group notification events carry the stanza's actor
//   as author / authorPn / authorUsername.
// - HB-928: app-state index value maps are deep-copied at every
//   adoption / snapshot boundary.
// - HB-929: countScheduledMedia and mediaSpoilerOf guard their
//   inner values — no raw TypeError on a null/non-record inner.
// - HB-930: ReconnectTimer.rearm() un-sticks a stopped timer
//   without zeroing attempts; WsTransport.connect() and the
//   client's fresh attempt both re-arm, so retries resume after
//   close() / exhaustion once a fresh attempt starts.
// Every test fails when its fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { createHmac, hkdfSync } from 'node:crypto'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { stubSignalProvider } from './helpers/signal-provider.mjs'
import { createHash } from 'node:crypto'
import { after, test } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { TransportError } from '../dist/esm/kernel/errors.js'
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
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { ReconnectTimer, WsTransport } from '../dist/esm/kernel/transport/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/index.js'
import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'
import { mediaSpoilerOf, withMediaSpoiler } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { countScheduledMedia } from '../dist/esm/services/scheduled.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => {
	await sleep(0)
	await sleep(0)
}
const waitFor = async (predicate, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	assert.fail('waitFor timed out')
}
const hasCode = (code) => (err) => err !== null && typeof err === 'object' && err.code === code

// ---- client rig (fix309-c shape, extended for Batch C) ----------------------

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
		this.finishDelivered = false
	}

	get state() {
		return this._state
	}

	connect() {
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

		if (this.rig.closeBeforeProcess && this.rig.closeOnSend === this.sendCount) {
			this.emitClose({ code: 1006, reason: 'gone', unexpected: true })
			return
		}

		this.process(data)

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
				// HB-898 add. 2: deliver one valid encrypted node in
				// the same chunk as the finish flight, so it lands in
				// the client's early-frame buffer and is routed by
				// the post-handshake early-frame loop.
				if (this.rig.deliverOnFinish && !this.finishDelivered) {
					this.finishDelivered = true
					const earlyNode = { tag: 'xearly', attrs: {}, content: [] }
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(earlyNode))))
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
		// HB-895 add. 4 (query case): a real transport reports its
		// close asynchronously — the poison-driven close must not
		// reject the pending query before query()'s own send-failed
		// rejection lands.
		if (this.rig.asyncClose) {
			const handlers = [...this.closeHandlers]
			queueMicrotask(() => {
				for (const handler of handlers) {
					handler({ code: 1000, reason: 'closed', unexpected: false })
				}
			})
			return
		}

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
		// HB-895 add. 3: a host transport whose subscribe throws
		// synchronously.
		if (this.rig.throwOnData) {
			throw new Error('boom-subscribe')
		}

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
		garbageHello: false,
		throwOnData: false,
		deliverOnFinish: false,
		asyncClose: false
	}
}

const makeClient = (rig, options = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		// Batch 3.0.25 amendment: pin the wire version so
		// handshake timing never waits on the live version
		// fetch (network latency is not under test here).
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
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

const answerIq = (node) => {
	if (node.tag === 'iq') {
		return { tag: 'iq', attrs: { type: 'result', id: node.attrs.id, to: node.attrs.from }, content: [] }
	}

	return undefined
}

// ---- signal provider harness (fix308-b shape) --------------------------------

const A_ID = '628111'
const B_ID = '628222'

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairFromBundle = async (a, b, bundle) => {
	await a.processPeerBundle(B_ID, bundle)
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
}

const freshSeed = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	return { identity: await donor.identityKeyPair(), registrationId: await donor.registrationId() }
}

// ---- HB-913 (provider sweep) --------------------------------------------------

class GatedSessionSaveStore extends InMemorySignalStore {
	constructor() {
		super()
		this.sessionSaveGate = undefined
		this.sessionSaveStarted = undefined
	}

	async saveSession(address, serialized) {
		if (this.sessionSaveGate) {
			const gate = this.sessionSaveGate
			this.sessionSaveGate = undefined
			this.sessionSaveStarted?.()
			await gate
		}

		return super.saveSession(address, serialized)
	}
}

test('HB-913: a reseed sweep removal lands behind an in-flight peer session save, not before it', async () => {
	const storeB = new GatedSessionSaveStore()
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(storeB)
	await pairFromBundle(a, b, await bundleFor(b))
	const hello1 = await a.encryptForPeer(B_ID, enc.encode('hello-1'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, hello1.kind, hello1.body)), 'hello-1')
	assert.ok(await storeB.loadSession('628111.0'), 'session exists before the race')
	assert.ok(await storeB.loadPeerIdentity('628111.0'), 'pin exists before the race')

	// The second message's decrypt saves the advanced session —
	// park that save mid-flight, holding the peer chain.
	const hello2 = await a.encryptForPeer(B_ID, enc.encode('hello-2'))
	let releaseSave
	const saveGate = new Promise((resolve) => {
		releaseSave = resolve
	})
	let saveStarted
	const saveStartedPromise = new Promise((resolve) => {
		saveStarted = resolve
	})
	storeB.sessionSaveGate = saveGate
	storeB.sessionSaveStarted = saveStarted
	const decrypting = b.decryptFromPeer(A_ID, hello2.kind, hello2.body)
	await saveStartedPromise

	// The reseed's sweep must queue behind the in-flight decrypt:
	// its session removal runs on the peer chain (post-fix) instead
	// of deleting immediately and letting the parked save
	// resurrect the record afterwards (pre-fix).
	const reseeding = b.reseedIdentity(await freshSeed())
	await sleep(30)
	releaseSave()
	assert.equal(dec.decode(await decrypting), 'hello-2')
	await reseeding
	// Batch 3.0.25 amendment (HB-913 add. 5): a removal
	// queued on a busy peer chain is no longer awaited by
	// the sweep (awaiting it deadlocks against the identity
	// bootstrap cycle) — it runs in chain order after the
	// in-flight operation settles. Chain-routed operations
	// already observe the post-removal state; a direct store
	// read must wait for the queued removals to land.
	const removalDeadline = Date.now() + 5000
	while (
		(await storeB.loadSession('628111.0')) !== undefined ||
		(await storeB.loadPeerIdentity('628111.0')) !== undefined
	) {
		if (Date.now() > removalDeadline) {
			break
		}

		await sleep(5)
	}

	assert.equal(await storeB.loadSession('628111.0'), undefined, 'the swept session stays gone after the in-flight save lands')
	assert.equal(await storeB.loadPeerIdentity('628111.0'), undefined, 'the swept pin stays gone')
})

// ---- HB-913 + add. 1 (auth-state adapter) --------------------------------------

class DelayedSetBackend extends MemoryAuthKeyValueStore {
	constructor() {
		super()
		this.delayKeys = new Set()
		this.delayMs = 120
	}

	async set(key, value) {
		if (this.delayKeys.has(key)) {
			await sleep(this.delayMs)
		}

		return super.set(key, value)
	}
}

test('HB-913 add. 1: adapter removePreKey joins the collection chain behind an in-flight save', async () => {
	const backend = new DelayedSetBackend()
	const auth = makeAuthStateFromStore(backend)
	const record = (await new EngineSignalProvider(new InMemorySignalStore()).generatePreKeys(7, 1))[0]
	backend.delayKeys.add('default:pre-key:7')
	const saving = auth.signalStore.savePreKey(record)
	await sleep(10)
	const removing = auth.signalStore.removePreKey(7)
	await Promise.all([saving, removing])
	assert.equal(await auth.signalStore.loadPreKey(7), undefined, 'the removal landed after the save, so the record stays gone')
})

test('HB-913: adapter removeSession / removePeerIdentity join their collection chains behind in-flight saves', async () => {
	const backend = new DelayedSetBackend()
	const auth = makeAuthStateFromStore(backend)
	backend.delayKeys.add('default:session:628111.1')
	const savingSession = auth.signalStore.saveSession('628111.1', await genuineSessionText())
	await sleep(10)
	const removingSession = auth.signalStore.removeSession('628111.1')
	await Promise.all([savingSession, removingSession])
	assert.equal(await auth.signalStore.loadSession('628111.1'), undefined, 'the session removal landed after the save')

	backend.delayKeys.add('default:peer-identity:628111.1')
	// HB-625 add. 8: peer identity keys are 33-byte prefixed keys.
	const savingPin = auth.signalStore.savePeerIdentity('628111.1', new Uint8Array(33).fill(5))
	await sleep(10)
	const removingPin = auth.signalStore.removePeerIdentity('628111.1')
	await Promise.all([savingPin, removingPin])
	assert.equal(await auth.signalStore.loadPeerIdentity('628111.1'), undefined, 'the pin removal landed after the save')
})

// ---- HB-917 + HB-863 add. 1 (combined reseed design, read side) -----------------

class GatedSpkSaveStore extends InMemorySignalStore {
	constructor() {
		super()
		this.gates = []
		this.usedGates = []
		this.identityGates = []
		this.usedIdentityGates = []
	}

	armGates(count) {
		this.gates = Array.from({ length: count }, () => {
			let release
			const promise = new Promise((resolve) => {
				release = resolve
			})
			return { promise, release }
		})
	}

	armIdentityGates(count) {
		this.identityGates = Array.from({ length: count }, () => {
			let release
			const promise = new Promise((resolve) => {
				release = resolve
			})
			return { promise, release }
		})
	}

	async saveSignedPreKey(record) {
		const gate = this.gates.shift()
		if (gate) {
			this.usedGates.push(gate)
			await gate.promise
		}

		return super.saveSignedPreKey(record)
	}

	async saveIdentity(identity) {
		const gate = this.identityGates.shift()
		if (gate) {
			this.usedIdentityGates.push(gate)
			await gate.promise
		}

		return super.saveIdentity(identity)
	}
}

test('HB-917 + HB-863 add. 1: ensureIdentity joins an in-flight reseed instead of serving the stale memo', async () => {
	const store = new GatedSpkSaveStore()
	const b = new EngineSignalProvider(store)
	const original = await b.identityKeyPair()
	const seed = await freshSeed()
	assert.notDeepEqual(seed.identity.publicKey, original.publicKey)

	// Park the reseed at its signed pre-key mint: the identity save
	// has landed, the mint has not.
	store.armGates(1)
	const reseeding = b.reseedIdentity(seed)
	await waitFor(() => store.usedGates.length >= 1)

	const reading = b.identityKeyPair()
	const outcome = await Promise.race([reading.then(() => 'resolved'), sleep(60).then(() => 'pending')])
	assert.equal(outcome, 'pending', 'an identity read during a reseed must join it, not resolve with the replaced identity')

	store.usedGates[0].release()
	await reseeding
	const joined = await reading
	assert.deepEqual(joined.publicKey, seed.identity.publicKey, 'the joined read resolves with the reseeded identity')
})

// ---- HB-863 add. 2 (combined reseed design, rotation write side) -----------------

test('HB-863 add. 1: an identity read started before the reseed identity save lands joins the reseed, not the stale memo', async () => {
	const store = new GatedSpkSaveStore()
	const b = new EngineSignalProvider(store)
	const original = await b.identityKeyPair()
	const seed = await freshSeed()
	assert.notDeepEqual(seed.identity.publicKey, original.publicKey)

	// Park the reseed BEFORE its identity save lands: the bootstrap
	// memo still holds the replaced identity at this point, so only
	// the ensureIdentity join (not the memo free, which happens
	// after the save) can stop a reader being served the old set.
	store.armIdentityGates(1)
	const reseeding = b.reseedIdentity(seed)
	await waitFor(() => store.usedIdentityGates.length >= 1)

	const reading = b.identityKeyPair()
	const outcome = await Promise.race([reading.then(() => 'resolved'), sleep(60).then(() => 'pending')])
	assert.equal(outcome, 'pending', 'a read in the pre-save window must join the reseed, not resolve with the replaced identity')

	store.usedIdentityGates[0].release()
	await reseeding
	const joined = await reading
	assert.deepEqual(joined.publicKey, seed.identity.publicKey)
})

test('HB-863 add. 2: a signed pre-key rotation in flight across a reseed cannot leave an old-identity current record', async () => {
	const store = new GatedSpkSaveStore()
	const b = new EngineSignalProvider(store)
	await b.identityKeyPair()
	const seed = await freshSeed()

	// Park the reseed at its identity save, and gate one signed
	// pre-key save. A rotation that starts in this window captures
	// the OLD identity from the not-yet-freed memo (pre-fix): its
	// mint save is the parked one, released last below — the wedge
	// shape. Post-fix the rotation's ensureIdentity joins the
	// reseed, so the only parked SPK save is the reseed's own mint.
	store.armIdentityGates(1)
	store.armGates(1)
	const reseeding = b.reseedIdentity(seed)
	await waitFor(() => store.usedIdentityGates.length >= 1)

	const rotating = b.generateSignedPreKey(2)
	await sleep(30)
	store.usedIdentityGates[0].release()
	await waitFor(() => store.usedGates.length >= 1)
	store.usedGates[0].release()

	await reseeding
	await rotating
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 2, 'the current signed pre-key verifies against the reseeded identity')
})

// ---- HB-863 add. 3 (rollback failure surfacing + retry self-heal) ------------------

class ReseedFaultStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failSpkSave = false
		this.failRollback = false
		this.oldIdentityPub = undefined
		this.oldRegistrationId = undefined
	}

	async saveSignedPreKey(record) {
		if (this.failSpkSave) {
			throw new Error('scripted signed pre-key save failure')
		}

		return super.saveSignedPreKey(record)
	}

	async saveIdentity(identity) {
		if (
			this.failRollback &&
			this.oldIdentityPub &&
			identity.publicKey.length === this.oldIdentityPub.length &&
			identity.publicKey.every((byte, index) => byte === this.oldIdentityPub[index])
		) {
			throw new Error('scripted rollback identity save failure')
		}

		return super.saveIdentity(identity)
	}

	async saveRegistrationId(registrationId) {
		if (this.failRollback && registrationId === this.oldRegistrationId) {
			throw new Error('scripted rollback registration save failure')
		}

		return super.saveRegistrationId(registrationId)
	}
}

test('HB-863 add. 3: a failed rollback surfaces on onStoreFailure and the retry verifies the SPK signature before early-returning', async () => {
	const store = new ReseedFaultStore()
	const failures = []
	const b = new EngineSignalProvider(store, { onStoreFailure: (err) => failures.push(err) })
	const original = await b.identityKeyPair()
	store.oldIdentityPub = original.publicKey
	store.oldRegistrationId = await b.registrationId()
	const seed = await freshSeed()

	store.failSpkSave = true
	store.failRollback = true
	await assert.rejects(() => b.reseedIdentity(seed), hasCode('signal/store-failed')) // HB-636 add.55: a store-origin save failure keeps its origin code
	assert.ok(failures.length >= 1, 'the rollback failure must surface on the host seam, not vanish')
	assert.equal(failures[0].code, 'signal/store-failed')

	// The store now holds the seed identity beside an old-identity
	// signed pre-key. A retry with the same seed must NOT no-op on
	// the identity match: it verifies the current SPK signature,
	// falls through to the full reseed, and heals the pair.
	store.failSpkSave = false
	store.failRollback = false
	await b.reseedIdentity(seed)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.signedPreKey.keyId, 2, 'the retry minted a fresh signed pre-key under the reseeded identity')
	assert.deepEqual((await b.identityKeyPair()).publicKey, seed.identity.publicKey)
})

// ---- HB-819 add. 1 (pairing-code rollback post-save re-check) -------------------


const genuineSessionText = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	return sa.loadSession('628222.0')
}

// HB-795 add. 43 / HB-625 add. 22: fixture pairs are genuine key pairs (the creds boundary proves them).
const PAIR_A = generateX25519KeyPair()
const PAIR_B = generateX25519KeyPair()
const KEY32 = PAIR_A.privateKey.toString('base64')
const KEY32B = PAIR_B.privateKey.toString('base64')
const REF = Buffer.from('ref-test-01', 'utf8')

const pcBaseCreds = () =>
	normalizeCredentials({
		identityKey: { public: PAIR_A.publicKey, private: PAIR_A.privateKey },
		noiseKey: { public: PAIR_B.publicKey, private: PAIR_B.privateKey },
		registrationId: 42
	})

const pcRegisteredCreds = () => {
	const creds = pcBaseCreds()
	creds.me = { id: '6281234567890@s.whatsapp.net', name: 'Rig User' }
	return creds
}

const helloResponse = (ref = REF) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: ref }] }]
})

const makePairingCodeHarness = ({ saveImpl } = {}) => {
	const store = new MemoryCredsStore()
	let current = pcBaseCreds()
	let isRegistered = false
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
				if (saveImpl) {
					await saveImpl(creds, store)
					return
				}

				await store.save(creds)
			},
			isRegistered: () => isRegistered
		},
		timeoutMs: 60_000,
		now: () => 1_000_000,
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
		store,
		get creds() {
			return current
		},
		completeQrPairing: async () => {
			current = pcRegisteredCreds()
			isRegistered = true
			await store.save(current)
		}
	}
}

test('HB-819 add. 1: a registration landing during the rollback save is repaired by persisting the live creds', async () => {
	let parkArmed = false
	let parkStarted
	const parkStartedPromise = new Promise((resolve) => {
		parkStarted = resolve
	})
	let releasePark
	const parkGate = new Promise((resolve) => {
		releasePark = resolve
	})
	const harness = makePairingCodeHarness({
		saveImpl: async (creds, store) => {
			// Park only the rollback save: the pre-request snapshot
			// shape (no `me`, no pairing code).
			if (parkArmed && creds.me === undefined && creds.pairingCode === undefined) {
				parkArmed = false
				parkStarted()
				await parkGate
			}

			await store.save(creds)
		}
	})
	await harness.manager.requestPairingCode('6281234567890')
	assert.equal(harness.manager.hasPendingPairing, true)

	parkArmed = true
	const cancelling = harness.manager.cancelPairingCode()
	await parkStartedPromise
	// The QR pairing completes while the rollback save is parked;
	// its own save lands first, then the rollback save lands over
	// it — the divergence the post-save re-check exists to repair.
	await harness.completeQrPairing()
	releasePark()
	assert.equal(await cancelling, true)

	const stored = await harness.store.load()
	assert.equal(stored.me?.id, '6281234567890@s.whatsapp.net', 'the store must hold the live registered creds, not the rollback snapshot')
	assert.equal(stored.pairingCode, undefined)
	assert.equal(harness.creds.me?.id, '6281234567890@s.whatsapp.net', 'memory creds stay registered')
})

// ---- HB-942 (PairingMachine reissue re-arm) --------------------------------------

const walkToHandshaken = (machine, channel) => {
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch(channel === 'code' ? 'handshake-done-code' : 'handshake-done')
}

const cycleBackToHandshake = (machine, channel) => {
	machine.dispatch('transport-lost')
	machine.dispatch('retry')
	machine.dispatch('transport-open')
	machine.dispatch(channel === 'code' ? 'handshake-done-code' : 'handshake-done')
}

test('HB-942 T1 (code -> scan): a fresh attempt entering the scan channel re-arms BOTH reissue counters', () => {
	const machine = new PairingMachine()
	walkToHandshaken(machine, 'code')
	// HB-1028 add. 1: the first challenge is an issuance, not
	// a reissue — 1 issuance + 3 reissues spends the code cap.
	for (let i = 0; i < 4; i += 1) {
		machine.dispatch('challenge-reissued')
	}

	assert.equal(machine.codeReissues, 3)
	assert.throws(() => machine.dispatch('challenge-reissued'), hasCode('session/challenge-reissue-exhausted'))

	cycleBackToHandshake(machine, 'scan')
	assert.equal(machine.state, 'awaiting-scan')
	assert.equal(machine.qrReissues, 0, 'the entered channel counter re-arms')
	assert.equal(machine.codeReissues, 0, 'the OTHER channel counter re-arms too')
	machine.dispatch('challenge-reissued')
	assert.equal(machine.qrReissues, 0, 'the first challenge of the fresh attempt is an issuance')
	machine.dispatch('challenge-reissued')
	assert.equal(machine.qrReissues, 1)
})

test('HB-942 T2 (scan -> code): a fresh attempt entering the code channel re-arms BOTH reissue counters', () => {
	const machine = new PairingMachine()
	walkToHandshaken(machine, 'scan')
	// HB-1028 add. 1: 1 issuance + 6 reissues spends the QR cap.
	for (let i = 0; i < 7; i += 1) {
		machine.dispatch('challenge-reissued')
	}

	assert.equal(machine.qrReissues, 6)
	assert.throws(() => machine.dispatch('challenge-reissued'), hasCode('session/challenge-reissue-exhausted'))

	cycleBackToHandshake(machine, 'code')
	assert.equal(machine.state, 'awaiting-code')
	assert.equal(machine.codeReissues, 0, 'the entered channel counter re-arms')
	assert.equal(machine.qrReissues, 0, 'the OTHER channel counter re-arms too')
	machine.dispatch('challenge-reissued')
	assert.equal(machine.codeReissues, 0, 'the first challenge of the fresh attempt is an issuance')
	machine.dispatch('challenge-reissued')
	assert.equal(machine.codeReissues, 1)
})

test('HB-942 control: switching channel via begin WITHIN one attempt resets neither counter (anti-laundering)', () => {
	const machine = new PairingMachine()
	walkToHandshaken(machine, 'scan')
	// HB-1028 add. 1: the first challenge is an issuance.
	machine.dispatch('challenge-reissued')
	machine.dispatch('challenge-reissued')
	machine.dispatch('challenge-reissued')
	assert.equal(machine.qrReissues, 2)

	machine.dispatch('begin')
	assert.equal(machine.state, 'awaiting-code')
	machine.dispatch('challenge-reissued')
	machine.dispatch('challenge-reissued')
	assert.equal(machine.codeReissues, 1)
	assert.equal(machine.qrReissues, 2, 'the scan budget survives the in-attempt switch')

	machine.dispatch('begin')
	assert.equal(machine.state, 'awaiting-scan')
	assert.equal(machine.qrReissues, 2)
	assert.equal(machine.codeReissues, 1)
	for (let i = 0; i < 4; i += 1) {
		machine.dispatch('challenge-reissued')
	}

	assert.equal(machine.qrReissues, 6)
	assert.throws(() => machine.dispatch('challenge-reissued'), hasCode('session/challenge-reissue-exhausted'))
})

// ---- HB-721 add. 4 (registered drop-and-reconnect is charged) ----------------------

test('HB-721 add. 4: drops of a registered session spend attempts and a handshake revalidation does not refund them', () => {
	const now = 1_700_000_000_000
	const machine = new PairingMachine({ maxAttempts: 5, attemptWindowMs: 600_000, now: () => now })
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('validation-ok')
	assert.equal(machine.state, 'registered')
	assert.equal(machine.attempts, 0)

	let last
	for (let cycle = 1; cycle <= 5; cycle += 1) {
		last = machine.dispatch('transport-lost')
		assert.equal(machine.attempts, cycle, `drop ${cycle} spends one attempt`)
		if (cycle < 5) {
			machine.dispatch('retry')
			machine.dispatch('transport-open')
			machine.dispatch('validation-ok')
			assert.equal(machine.state, 'registered')
			assert.equal(machine.attempts, cycle, 'the successful reconnect revalidation must not refund the drop charge')
		}
	}

	assert.equal(last.attemptsExhausted, true, 'the fifth drop spends the budget')
	assert.throws(() => machine.dispatch('retry'), hasCode('session/attempts-exhausted'))
})

// ---- HB-927 (messages lock-handle expired observation) ---------------------------

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_LID = '100000000000002@lid'

class MsgFakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}
}

class MsgStubSignal {
	constructor() {
		this.plaintext = undefined
		this.encryptPeerIds = []
		this.gateByPeer = new Map()
	}

	async encryptForPeer(peerId, protoBytes) {
		this.encryptPeerIds.push(peerId)
		const gate = this.gateByPeer.get(peerId)
		if (gate !== undefined) {
			this.gateByPeer.delete(peerId)
			await gate
		}

		return { kind: 'msg', body: protoBytes }
	}

	// HB-789 add. 2: the MessagesService constructor refuses a
	// provider without the full send surface.
	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle() {}

	async resetPeer() {}

	async decryptFromPeer() {
		return this.plaintext
	}

	// Receive-side group surface: required at construction since
	// HB-789 addendum 3 / HB-778 addendum 1 (batch C2).
	async decryptFromGroup() {
		throw new Error('not used by these tests')
	}

	async processGroupDistribution() {}

	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

test('HB-927: a failed multi-form lock acquisition leaves no orphaned expired rejection', async () => {
	const rejections = []
	const onRejection = (err) => rejections.push(err)
	process.on('unhandledRejection', onRejection)
	try {
		const signal = new MsgStubSignal()
		const { buildOutgoing } = await import('../dist/esm/services/content.js')
		signal.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		const port = new MsgFakePort(signal, A_JID)
		const bus = new TypedBus()
		const service = new MessagesService(port, bus, {
			store: new MemoryMessageStore(),
			sleep: async () => {},
			lockTimeoutMs: 120
		})
		service.start()

		// Send #1 holds the PN-form lock, parked inside encrypt.
		let releaseEncrypt
		// HB-1045: the send encrypts under the per-device slot.
		signal.gateByPeer.set(
			'628222.0',
			new Promise((resolve) => {
				releaseEncrypt = resolve
			})
		)
		const first = service.send(B_JID, { text: 'satu' })
		first.catch(() => {})
		await waitFor(() => signal.encryptPeerIds.includes('628222.0'))

		// The peer's LID form becomes known mid-flight: send #2 (to
		// the LID) now needs BOTH forms — it takes the LID lock at
		// once, then waits on the PN lock until the single deadline.
		port.identity.link(B_JID, B_LID)
		await assert.rejects(() => service.send(B_LID, { text: 'dua' }), hasCode('messages/lock-timeout'))

		// The LID handle's hold timer fired at the same deadline:
		// its `expired` rejection must have an observer (the fix),
		// never surface as an unhandled rejection.
		await sleep(80)
		assert.equal(rejections.length, 0, `no orphaned rejection may surface, got ${rejections.length}`)

		releaseEncrypt()
		await first.catch(() => {})
		service.dispose()
	} finally {
		process.off('unhandledRejection', onRejection)
	}
})

// ---- HB-937 (query attrs validation) ----------------------------------------------

test('HB-937: query() rejects a non-plain-record attrs with codec/invalid-attrs before any frame is built', async () => {
	const rig = makeRig()
	rig.script = answerIq
	const { client } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	await client.connect()
	assert.equal(client.session.state(), 'registered')

	const attrs = Object.create({ polluted: 1 })
	Object.assign(attrs, { id: 'q-bad', type: 'get', to: 'server', xmlns: 'probe' })
	await assert.rejects(() => client.query({ tag: 'iq', attrs, content: [] }), hasCode('codec/invalid-attrs'))

	const arrayAttrs = ['type', 'get']
	await assert.rejects(() => client.query({ tag: 'iq', attrs: arrayAttrs, content: [] }), hasCode('codec/invalid-attrs'))

	// Control: a plain record queries and resolves normally.
	const reply = await client.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'probe' }, content: [] })
	assert.equal(reply.tag, 'iq')
	await client.end()
})

// ---- HB-895 add. 3 (subscribe wrap) --------------------------------------------------

test('HB-895 add. 3: a synchronously-throwing transport subscribe surfaces as session/subscribe-failed', async () => {
	const rig = makeRig()
	rig.throwOnData = true
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	await assert.rejects(
		client.connect(),
		(err) => err.name === 'SessionError' && err.code === 'session/subscribe-failed' && /boom-subscribe/.test(err.message)
	)
	await client.end()
})

// ---- HB-895 add. 4 (send error wrap) ----------------------------------------------------

test('HB-895 add. 4: a raw transport throw surfaces as session/send-failed on sendNode, sendNodeTracked and query', async () => {
	const node = { tag: 'xsend', attrs: {}, content: [] }

	const rigA = makeRig()
	rigA.script = answerIq
	const a = makeClient(rigA, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	await a.client.connect()
	rigA.throwSend = true
	assert.throws(() => a.client.session.sendNode(node), hasCode('session/send-failed'))
	await a.client.end()

	const rigB = makeRig()
	rigB.script = answerIq
	const b = makeClient(rigB, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	await b.client.connect()
	rigB.throwSend = true
	await assert.rejects(() => b.client.session.sendNodeTracked(node), hasCode('session/send-failed'))
	await b.client.end()

	const rigC = makeRig()
	rigC.script = answerIq
	rigC.asyncClose = true
	const c = makeClient(rigC, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	await c.client.connect()
	rigC.throwSend = true
	await assert.rejects(
		() => c.client.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'probe' }, content: [] }),
		hasCode('session/send-failed')
	)
	await c.client.end()
})

// ---- HB-895 add. 5 (ownPreKeyBundle shape validation) --------------------------------------

test('HB-895 add. 5: a malformed handshake bundle is refused with session/prekey-bundle-failed', async () => {
	const rig = makeRig()
	// HB-789 add. 4: full provider surface; the malformed bundle return is the rig's.
	const provider = stubSignalProvider({
		ownPreKeyBundle: async () => ({})
	})
	const { client } = makeClient(rig, { signalProvider: provider, reconnect: { enabled: false } })
	await assert.rejects(client.connect(), hasCode('session/prekey-bundle-failed'))
	await client.end()
})

test('HB-895 add. 5: a malformed rotation bundle reports session/prekey-bundle-failed on the prekeys.upload event', async () => {
	const rig = makeRig()
	rig.script = answerIq
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const original = provider.ownPreKeyBundle.bind(provider)
	provider.ownPreKeyBundle = async (options) => (options?.rotateSignedPreKey ? {} : original(options))
	const { client } = makeClient(rig, { signalProvider: provider, initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	// The replenishment pass mints a full pre-key batch; allow
	// for the proof-bound mint cost on a loaded host.
	await waitFor(() => uploads.length >= 1, 30_000)
	uploads.length = 0
	await client.rotateSignedPreKey()
	assert.deepEqual(uploads.at(-1), { status: 'failed', code: 'session/prekey-bundle-failed' })
	await client.end()
})

test('HB-895 add. 5: a malformed upload bundle reports session/prekey-bundle-failed on the prekeys.upload event', async () => {
	const rig = makeRig()
	rig.script = answerIq
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const original = provider.ownPreKeyBundle.bind(provider)
	provider.ownPreKeyBundle = async (options) => (options?.oneTimeCount > 0 ? {} : original(options))
	const { client } = makeClient(rig, { signalProvider: provider, initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	await client.connect()
	await waitFor(() => uploads.some((payload) => payload.status === 'failed'))
	assert.deepEqual(
		uploads.find((payload) => payload.status === 'failed'),
		{ status: 'failed', code: 'session/prekey-bundle-failed' }
	)
	await client.end()
})

// ---- HB-898 add. 2 (early-frame loop attachment re-check) -------------------------------------

test('HB-898 add. 2: a handler closing the transport during the early-frame loop fails the attempt — no zombie open', async () => {
	const rig = makeRig()
	rig.sync = true
	rig.deliverOnFinish = true
	const { client, holder } = makeClient(rig, { reconnect: { enabled: false } })
	client.onNode('xearly', () => {
		holder.transport.emitClose({ code: 1006, reason: 'gone', unexpected: true })
	})
	await assert.rejects(client.connect(), hasCode('session/transport-closed'))
	assert.notEqual(client.session.state(), 'awaiting-scan')
	await client.end()
})

test('HB-898 add. 2 control: the same early frame without a closing handler lets the connect complete', async () => {
	const rig = makeRig()
	rig.sync = true
	rig.deliverOnFinish = true
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	await client.end()
})

// ---- HB-899 add. 2 (ghost data guard) -------------------------------------------------------------

test('HB-899 add. 2: data delivered through a detached transport handler never reaches the live session', async () => {
	const rig = makeRig()
	rig.noUnsubscribe = true
	rig.leakHandlersOnDispose = true
	rig.script = (node) => (node.tag === 'iq' && node.attrs.xmlns === 'ghostprobe' ? undefined : answerIq(node))
	const transports = []
	const { client } = makeClient(rig, {
		initialCreds: registeredRaw(),
		transportFactory: () => {
			const transport = new FakeTransport(rig)
			transports.push(transport)
			return transport
		}
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	assert.equal(transports.length, 1)

	transports[0].drop()
	await waitFor(() => transports.length >= 2 && client.session.state() === 'registered')
	assert.ok(transports[0].dataHandlers.size >= 1, 'the dead transport kept the client data handler (ghost shape)')

	let settled = false
	const query = client.query({ tag: 'iq', attrs: { id: 'ghost-q1', type: 'get', xmlns: 'ghostprobe' }, content: [] }, 3000)
	query.then(
		() => {
			settled = true
		},
		() => {
			settled = true
		}
	)
	const ghostBytes = frameMessage(transports[1].cipher.encrypt(encodeNode({ tag: 'iq', attrs: { type: 'result', id: 'ghost-q1' }, content: [] })))
	// The frame is valid for the LIVE session's cipher — only the
	// handler it arrives through is dead. Post-fix the identity
	// guard drops it; pre-fix it resolves the live query.
	transports[0].deliver(ghostBytes)
	// Generous settle window: under load the microtask
	// delivery and any erroneous settlement need room to
	// land before the assertion reads the flag.
	await sleep(200)
	assert.equal(settled, false, 'the ghost delivery must not settle the live query')

	transports[1].deliver(ghostBytes)
	const reply = await query
	assert.equal(reply.attrs.id, 'ghost-q1')
	await client.end()
})

// ---- HB-926 (group notification actor fields) ---------------------------------------------

const nNode = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class NotifFakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('notifications never query')
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const GROUP = '120363012345678901@g.us'
const ACTOR = '6281111111111@s.whatsapp.net'
const ACTOR_LID = '100000000000009@lid'
const ADDED = '6289999999999@s.whatsapp.net'
const REQUESTER = '6285555555555@s.whatsapp.net'

const makeNotifService = () => {
	const port = new NotifFakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['group-participants.update', 'groups.update', 'group.join-request']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

const gp2x = (id, children, extraAttrs = {}) =>
	nNode('notification', { from: GROUP, id, t: '1793000000', type: 'w:gp2', ...extraAttrs }, children)

const actorAttrs = { participant: ACTOR_LID, participant_pn: ACTOR, participant_username: 'actoruser' }
const actorFields = { author: ACTOR_LID, authorPn: ACTOR, authorUsername: 'actoruser' }

test('HB-926: group-participants.update carries the stanza actor as author fields (add and modify)', async () => {
	const { port, events } = makeNotifService()
	port.emitNode('notification', gp2x('C926-add', [nNode('add', {}, [nNode('participant', { jid: ADDED })])], actorAttrs))
	port.emitNode('notification', gp2x('C926-modify', [nNode('modify', {}, [nNode('participant', { jid: ADDED })])], actorAttrs))
	await flush()
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [ADDED], action: 'add', ...actorFields } },
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [ADDED], action: 'modify', ...actorFields } }
	])
})

test('HB-926: groups.update carries the stanza actor as author fields (subject and invite)', async () => {
	const { port, events } = makeNotifService()
	port.emitNode('notification', gp2x('C926-subject', [nNode('subject', { subject: 'Nama Baru' })], actorAttrs))
	port.emitNode('notification', gp2x('C926-invite', [nNode('invite', { code: 'invite-code-1' })], actorAttrs))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, subject: 'Nama Baru', ...actorFields }] } },
		{ name: 'groups.update', payload: { groups: [{ id: GROUP, inviteCode: 'invite-code-1', ...actorFields }] } }
	])
})

test('HB-926: group.join-request carries the stanza actor alongside the requester', async () => {
	const { port, events } = makeNotifService()
	port.emitNode(
		'notification',
		gp2x('C926-request', [nNode('request', {}, [nNode('participant', { jid: REQUESTER })])], actorAttrs)
	)
	await flush()
	assert.deepEqual(events, [
		{ name: 'group.join-request', payload: { id: GROUP, participant: REQUESTER, action: 'request', ...actorFields } }
	])
})

test('HB-926 control: a stanza without a participant attribute emits no author fields', async () => {
	const { port, events } = makeNotifService()
	port.emitNode('notification', gp2x('C926-plain', [nNode('add', {}, [nNode('participant', { jid: ADDED })])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [ADDED], action: 'add' } }
	])
})

// ---- HB-928 (app-state index map deep copy) ---------------------------------------------------

const appSeed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
const appKeys = {
	keyId: appSeed('key-id'),
	indexKey: appSeed('index'),
	valueEncryptionKey: appSeed('enc'),
	valueMacKey: appSeed('vmac'),
	snapshotMacKey: appSeed('smac'),
	patchMacKey: appSeed('pmac')
}
const appOkPort = { query: async () => nNode('iq', { type: 'result' }, []) }
const patchSpec = {
	collection: 'regular_low',
	index: ['628222@s.whatsapp.net'],
	apiVersion: 3,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true)
}

// Fixture note: index values are full 32-byte value MACs — a short
// value is refused at adoption (HB-593 add. 1), so the deep-copy
// probes below carry real-width MACs with marker bytes.
const valueMac = (markers) => {
	const mac = new Uint8Array(32)
	mac.set(markers)
	return mac
}
// HB-593 add. 9 (3.0.28): the collection hash must fold
// from its index map or adoption refuses the state.
const foldHash = (valueMacs) => {
	const hash = Buffer.alloc(128)
	for (const mac of valueMacs) {
		const expanded = Buffer.from(hkdfSync('sha256', mac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
		for (let at = 0; at < 128; at += 2) {
			hash.writeUInt16LE((hash.readUInt16LE(at) + expanded.readUInt16LE(at)) & 0xffff, at)
		}
	}

	return new Uint8Array(hash)
}

test('HB-928: resyncCollection deep-copies the snapshot index values', () => {
	const patcher = new AppStatePatcher(appOkPort, { keys: () => appKeys })
	const snapshot = {
		version: 3,
		hash: foldHash([valueMac([1, 2, 3])]),
		indexValueMap: new Map([['k1', valueMac([1, 2, 3])]])
	}
	patcher.resyncCollection('regular_low', snapshot)
	snapshot.indexValueMap.get('k1')[0] = 99
	const state = patcher.collectionState('regular_low')
	assert.equal(state.indexValueMap.get('k1')[0], 1, 'mutating the handed-in snapshot must not corrupt live state')
})

test('HB-928: collectionState returns a deep copy — mutating it does not corrupt live state', () => {
	const patcher = new AppStatePatcher(appOkPort, { keys: () => appKeys })
	patcher.resyncCollection('regular_low', {
		version: 3,
		hash: foldHash([valueMac([1, 2, 3])]),
		indexValueMap: new Map([['k1', valueMac([1, 2, 3])]])
	})
	const snapshot = patcher.collectionState('regular_low')
	snapshot.indexValueMap.get('k1')[1] = 77
	assert.equal(patcher.collectionState('regular_low').indexValueMap.get('k1')[1], 2)
})

test('HB-928: a keys-provider state is deep-copied when adopted', async () => {
	const provided = {
		version: 5,
		hash: foldHash([valueMac([9, 9])]),
		indexValueMap: new Map([['k9', valueMac([9, 9])]])
	}
	const provider = { keys: () => appKeys, state: () => provided }
	const patcher = new AppStatePatcher(appOkPort, provider)
	// HB-593 addendum 4: a preview no longer adopts state;
	// adoption happens on the live apply path.
	await patcher.applyPatch(patchSpec)
	provided.indexValueMap.get('k9')[0] = 0
	assert.equal(patcher.collectionState('regular_low').indexValueMap.get('k9')[0], 9, 'mutating the provider state after adoption must not leak in')
})

// ---- HB-929 (inner-shape guards) ------------------------------------------------------------------

const SHA32 = new Uint8Array(32).fill(4)
const imageContent = () => ({
	image: { url: 'https://mmg.whatsapp.net/x', mimetype: 'image/jpeg', fileSha256: SHA32, mediaKey: SHA32, directPath: '/x' }
})

test('HB-929: countScheduledMedia refuses a non-record album/product inner with content/invalid-shape, not a raw TypeError', () => {
	for (const bad of [{ album: null }, { album: 42 }, { album: 'x' }, { product: null }, { product: 42 }]) {
		assert.throws(() => countScheduledMedia(bad), hasCode('content/invalid-shape'))
	}

	// Controls: well-formed shapes still count.
	assert.equal(countScheduledMedia({ album: { items: [1, 2, 3] } }), 3)
	assert.equal(countScheduledMedia({ product: { productId: 'p1', title: 'T', image: {} } }), 1)
	assert.equal(countScheduledMedia({ text: 'hi' }), 0)
})

test('HB-929: mediaSpoilerOf answers false for a non-record inner instead of throwing a raw TypeError', () => {
	assert.equal(mediaSpoilerOf({ image: null }), false)
	assert.equal(mediaSpoilerOf({ image: 42 }), false)
	// Controls: the spoiler mark still reads through the tolerant path.
	assert.equal(mediaSpoilerOf(withMediaSpoiler(imageContent())), true)
	assert.equal(mediaSpoilerOf(imageContent()), false)
})

// ---- HB-930 (ReconnectTimer rearm) ---------------------------------------------------------------------

test('HB-930: ReconnectTimer.rearm() un-sticks a stopped timer without zeroing the attempt count', async () => {
	let fired = 0
	const timer = new ReconnectTimer({ baseMs: 10, factor: 1, maxMs: 10 }, () => {
		fired += 1
	})
	assert.ok(timer.schedule() > 0)
	await sleep(30)
	assert.equal(fired, 1)
	timer.stop()
	assert.equal(timer.schedule(), 0, 'a stopped timer schedules nothing')
	await sleep(30)
	assert.equal(fired, 1)
	timer.rearm()
	assert.equal(timer.attempts, 1, 'rearm does not zero the attempt count')
	assert.ok(timer.schedule() > 0, 'a re-armed timer schedules again')
	await sleep(30)
	assert.equal(fired, 2)
	timer.stop()
})

test('HB-930: WsTransport retries resume when connect() is called after close() stopped the timer', async () => {
	const server = await startFakeServer()
	const transport = new WsTransport({ url: server.url, reconnect: { baseMs: 20, factor: 1, maxMs: 25 }, connectTimeoutMs: 1000 })
	const errors = []
	transport.onError((err) => errors.push(err))
	try {
		await transport.connect()
		await transport.close()
		await server.close()
		// The manual connect after close() fails (server gone) —
		// post-fix its close path schedules retries on the re-armed
		// timer, so further errors accrue; pre-fix the stopped
		// timer never fires again and exactly one error exists.
		await assert.rejects(() => transport.connect(), (err) => err.code !== undefined)
		const afterManual = errors.length
		// Poll instead of a fixed sleep: one retry attempt's
		// wall time stretches under suite CPU contention,
		// but the resumed cadence must still accrue errors.
		const deadline = Date.now() + 5000
		while (errors.length < afterManual + 2 && Date.now() < deadline) {
			await sleep(10)
		}

		assert.ok(errors.length >= afterManual + 2, `retries must resume after the manual connect, got ${errors.length} errors`)
	} finally {
		transport.dispose()
	}
})

test('HB-930: a fresh manual connect after pairing exhaustion re-arms the client reconnect loop', async () => {
	const rig = makeRig()
	rig.script = answerIq
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		connectTimeoutMs: 150,
		// Batch 3.0.25 amendment (HB-729 add. 23): see makeClient.
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')

	// Every reconnect attempt now dies in the handshake (silent
	// sends): the drop charge plus the failed attempts spend the
	// pairing budget and the machine lands in `failed`, which
	// stops the reconnect timer (sticky).
	rig.silentSend = true
	holder.transport.drop()
	await waitFor(() => client.session.state() === 'failed', 9000)

	// The pairing window shifts; a manual connect is a legal
	// fresh attempt. Its own failure (sends still silent) must be
	// followed by timer-driven retries — post-fix the re-arm in
	// doConnect lets schedule() fire again; pre-fix the stopped
	// timer strands the machine in `recovering`.
	const realNow = Date.now
	Date.now = () => realNow() + 11 * 60 * 1000
	try {
		const attemptsBefore = rig.connectCount
		// The manual attempt itself still fails (sends still
		// silent) — what matters is what happens AFTER it: only a
		// re-armed timer drives the next attempt.
		await assert.rejects(client.connect())
		rig.silentSend = false
		await waitFor(() => client.session.state() === 'registered' && rig.connectCount >= attemptsBefore + 2, 6000)
	} finally {
		Date.now = realNow
	}

	await client.end()
})
