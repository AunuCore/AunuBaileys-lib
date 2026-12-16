// Fix-batch 3.0.3 extension regression tests — CLIENT cluster.
//
// Covers: HB-685 add.1 facet 1 (finishPairing saves credentials with
// a raw, unbounded store call — a never-settling save parked
// completePairing forever), HB-721 (resetPairing does not clear the
// memoized WA Web version resolution, so a stale version survives a
// pairing reset), HB-722 (pinned version components are not sanitized
// in wa-version.ts, and a poisoned pin makes fetchLatestWaVersion
// throw despite its never-throws contract), HB-726 (a stale
// reassembler timer closes a healthy new transport after a reconnect
// — doConnect replaces the reassembler without disposing the old one).
//
// The client rig mirrors test/fix303-client.test.mjs (FakeTransport +
// real NoiseResponder, fully offline). Every test fails without its
// fix.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import {
	BUNDLED_WA_VERSION,
	createClient,
	fetchLatestBaileysVersion,
	fetchLatestWaVersion
} from '../dist/esm/client/index.js'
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
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

// ---- HB-685 add.1 facet 1: finishPairing save is bounded --------------------

test('HB-685 add.1: completePairing settles with creds-save-failed when the store save never settles', async () => {
	const rig = makeRig()
	class HangingSaveStore extends MemoryCredsStore {
		constructor() {
			super()
			this.hangSave = false
		}

		async save(creds) {
			if (this.hangSave) {
				// Never settles, like a wedged host store.
				await new Promise(() => {})
			}

			await super.save(creds)
		}
	}
	const store = new HangingSaveStore()
	const { client } = makeClient(rig, { credsStore: store, credsLoadTimeoutMs: 60, reconnect: { enabled: false } })
	const credsEvents = []
	client.events.on('creds', (payload) => credsEvents.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		client.supplyChallenge({ kind: 'qr', value: 'QR-EXT-1' })

		store.hangSave = true
		await assert.rejects(
			Promise.race([
				client.completePairing(registeredRaw()),
				sleep(2000).then(() => {
					throw new Error('completePairing never settled')
				})
			]),
			(err) => err.name === 'SessionError' && err.code === 'session/creds-save-failed',
			'a never-settling finishPairing save must fail bounded, not park completePairing forever'
		)
		assert.equal(credsEvents.length, 0, 'success is never announced for a save that did not land')
		assert.equal(client.session.state(), 'validating', 'the completion stays retryable in validating')

		// The in-flight guard cleared and the retry path still works:
		// with a healthy store the same completion registers.
		store.hangSave = false
		await client.completePairing(registeredRaw())
		assert.equal(client.session.state(), 'registered')
		assert.equal(credsEvents.length, 1)
	} finally {
		await client.end()
	}
})

// ---- HB-721: resetPairing clears the memoized version resolution ------------

test('HB-721: resetPairing clears the memoized version resolution — the next connect re-resolves', async () => {
	const rig = makeRig()
	let fetchCalls = 0
	const fetchLatestVersion = async () => {
		fetchCalls += 1
		return [2, 3000, 2000000000 + fetchCalls]
	}
	const { client, holder } = makeClient(rig, {
		fetchLatestVersion,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const dropper = setInterval(() => {
		if (holder.transport && holder.transport.state === 'open' && client.session.state() === 'awaiting-scan') {
			holder.transport.drop()
		}
	}, 5)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		assert.equal(fetchCalls, 1, 'the first connect resolves the version once')

		// Burn the attempt budget with repeated drops. HB-721
		// addendum 2 superseded the original memo-keeps clause for
		// unregistered pairing cycles: every pairing transport drop
		// now clears the memo, so each reconnect attempt re-resolves
		// (a stale pin mid-pairing-window was the add. 2 wedge).
		await waitFor(() => client.session.state() === 'failed')
		assert.ok(fetchCalls > 1, 'each pairing reconnect re-resolves after its drop (HB-721 add. 2)')
		const burnedFetches = fetchCalls

		client.resetPairing()
		assert.equal(client.session.state(), 'idle')

		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		assert.equal(fetchCalls, burnedFetches + 1, 'a connect after resetPairing must re-resolve instead of reusing the stale memo')
	} finally {
		clearInterval(dropper)
		await client.end()
	}
})

// ---- HB-722: pin components are sanitized; the combined fetcher never throws --

const POISONED_PIN_BODY = 'const version = [2, 3000, 99999999999999999999999]\n'
const GOOD_SW_BODY = 'x"client_revision":1056665813,y'

test('HB-722: a pin component beyond the safe-integer range is rejected by fetchLatestBaileysVersion', async () => {
	const latest = await fetchLatestBaileysVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => POISONED_PIN_BODY })
	})
	assert.deepEqual(
		latest,
		{ version: [...BUNDLED_WA_VERSION], isLatest: false },
		'a poisoned pin component must degrade to the bundled floor, not be reported as the latest version'
	)
})

test('HB-722: fetchLatestWaVersion never throws on a poisoned pin — the live sw.js value still wins', async () => {
	const latest = await fetchLatestWaVersion({
		fetchImpl: async (url) =>
			url.includes('sw.js')
				? { ok: true, status: 200, text: async () => GOOD_SW_BODY }
				: { ok: true, status: 200, text: async () => POISONED_PIN_BODY }
	})
	assert.deepEqual(latest, { version: [2, 3000, 1056665813], isLatest: true })
})

test('HB-722: fetchLatestWaVersion never throws on a poisoned pin when it is the only source', async () => {
	const latest = await fetchLatestWaVersion({
		fetchImpl: async (url) =>
			url.includes('sw.js')
				? { ok: false, status: 503, text: async () => '' }
				: { ok: true, status: 200, text: async () => 'const version = [99999999999999999999999, 3000, 1056665813]\n' }
	})
	assert.deepEqual(
		latest,
		{ version: [...BUNDLED_WA_VERSION], isLatest: false },
		'a poisoned pin is discarded as an invalid candidate, leaving the bundled floor'
	)
})

// ---- HB-726: a stale reassembler timer must not close the new transport ----

test('HB-726: a partial frame followed by a reconnect does not let the old reassembler timer close the new transport', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, {
		partialFrameTimeoutMs: 1000,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')

		// A partial frame (3-byte length header claiming 20 bytes, only
		// 2 payload bytes) arms the reassembler deadline on transport 1.
		holder.transport.deliver(new Uint8Array([0, 0, 20, 1, 2]))
		await sleep(50)
		holder.transport.drop()
		await waitFor(() => rig.connectCount >= 2 && client.session.state() === 'awaiting-scan')
		assert.equal(rig.connectCount, 2, 'the reconnect completes on a fresh transport')

		// Past the old deadline: without the fix the stale timer fires
		// here and closes the new transport (connectCount 3, unexpected).
		await sleep(1500)
		assert.equal(rig.connectCount, 2, 'the stale reassembler timer must not close the new transport')
		assert.equal(client.session.state(), 'awaiting-scan')
		assert.equal(holder.transport.state, 'open')
	} finally {
		await client.end()
	}
})
