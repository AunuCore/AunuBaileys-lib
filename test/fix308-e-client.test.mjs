// fix308-e-client.test.mjs — Batch E regression tests for release
// 3.0.8 (client/session layer):
// - HB-891: sendNodeTracked encrypted BEFORE the transport
//   handoff — a hung/lost encrypted frame consumed a Noise nonce
//   and desynchronized the session while later sends reported
//   success. Dispatch is now serialized (a frame is encrypted
//   only after the previous tracked write settles) and a failed
//   handoff poisons the session into the re-handshake path.
// - HB-881: createClient accepted any pairingMode and silently
//   behaved as QR for anything but exactly 'code'.
// - HB-886: a second concurrent end() resolved while the first
//   teardown was still running.
// - HB-525 add. 1: onTransportClosed gated recovery on
//   `unexpected`, not on `ended` — an expected close that did not
//   come from end() left pending queries hanging and the machine
//   claiming `registered` on a dead session.
// - HB-721 add. 2: the version memo pinned UNREGISTERED pairing
//   clients across every reconnect cycle; any transport drop now
//   clears it.
// - HB-813 add. 1: the handshake early-frame loop had no break —
//   every garbage frame called transport.close() again.
//
// Fully offline, against the scripted fake Transport whose server
// side is the real NoiseResponder (the fix307-e rig shape). This
// rig defers the close EVENT to a macrotask so the ordering
// between the close path and the serialized send dispatch is
// deterministic.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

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
		receivedPlain: [],
		script: (node) => node,
		// Tracked-send behaviour: undefined leaves sendTracked
		// absent (facade fallback), 'settle' writes through send(),
		// 'scripted' hands the test one deferred per call.
		tracked: undefined,
		// Garbage frames appended to the server-hello chunk
		// (HB-813 add. 1 probe shape).
		earlyGarbage: 0
	}
}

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
		this.sendThrows = false
		this.trackedCalls = []
		this.trackedDeferreds = []
		if (rig.tracked === 'settle') {
			this.sendTracked = async (data) => {
				this.send(data)
			}
		} else if (rig.tracked === 'scripted') {
			this.sendTracked = (data) => {
				this.trackedCalls.push(data)
				let resolve
				let reject
				const promise = new Promise((res, rej) => {
					resolve = res
					reject = rej
				})
				this.trackedDeferreds.push({ resolve, reject })
				return promise
			}
		}
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
	}

	send(data) {
		if (this.sendThrows) {
			throw new Error('send blew up')
		}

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
					if (this.rig.earlyGarbage > 0) {
						const parts = [hello]
						for (let i = 0; i < this.rig.earlyGarbage; i += 1) {
							parts.push(frameMessage(Uint8Array.of(0x41)))
						}

						this.deliver(Buffer.concat(parts))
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

	/** Settle scripted tracked write `index` as a confirmed socket write. */
	confirmTracked(index) {
		this.send(this.trackedCalls[index])
		this.trackedDeferreds[index].resolve()
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	deliverRaw(bytes) {
		this.deliver(bytes)
	}

	async close() {
		this.stats.closeCalls = (this.stats.closeCalls ?? 0) + 1
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		setTimeout(() => {
			if (this.closeEventFired) {
				return
			}

			this.closeEventFired = true
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		}, 0)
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

// ---- HB-881 ---------------------------------------------------------------------

test('HB-881: createClient refuses an unrecognized pairingMode at construction', () => {
	assert.throws(() => createClient({ url: 'ws://rig.invalid', pairingMode: 'banana' }), hasCode('config/bad-pairing-mode'))
	assert.throws(() => createClient({ url: 'ws://rig.invalid', pairingMode: 42 }), hasCode('config/bad-pairing-mode'))
	assert.throws(() => createClient({ url: 'ws://rig.invalid', pairingMode: null }), hasCode('config/bad-pairing-mode'))
	// Controls: the two recorded modes and the omitted default construct fine.
	assert.ok(createClient({ url: 'ws://rig.invalid', pairingMode: 'scan' }))
	assert.ok(createClient({ url: 'ws://rig.invalid', pairingMode: 'code' }))
	assert.ok(createClient({ url: 'ws://rig.invalid' }))
})

// ---- HB-891 ---------------------------------------------------------------------

test('HB-891: a tracked send is not encrypted or handed off until the previous tracked write settles', async () => {
	const rig = makeRig()
	rig.tracked = 'scripted'
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const transport = holder.transport
		const first = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891-a', type: 'get' } })
		const second = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891-b', type: 'get' } })
		first.catch(() => {})
		second.catch(() => {})
		await sleep(30)
		assert.equal(transport.trackedCalls.length, 1, 'the second frame must not be handed off while the first write is unconfirmed')
		assert.ok(!rig.receivedPlain.some((entry) => entry.attrs?.id === 'hb891-b'), 'the second frame never reached the wire')

		// The first write fails at the socket: the first caller sees
		// the write failure, the second is refused as poisoned (its
		// nonce was never spent), and the poisoned session recovers
		// through the failure-close reconnect.
		transport.trackedDeferreds[0].reject(new Error('socket write blew up'))
		await assert.rejects(first, (err) => err.message === 'socket write blew up')
		await assert.rejects(second, hasCode('session/session-poisoned'))
		await waitFor(() => rig.connectCount >= 2 && client.session.state() === 'registered')
	} finally {
		await client.end()
	}
})

test('HB-891 control: concurrent tracked sends on a healthy transport all land, in issue order', async () => {
	const rig = makeRig()
	rig.tracked = 'settle'
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		await Promise.all([
			client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891-c1', type: 'get' } }),
			client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891-c2', type: 'get' } })
		])
		const ids = rig.receivedPlain.map((entry) => entry.attrs?.id).filter((id) => typeof id === 'string' && id.startsWith('hb891-'))
		assert.deepEqual(ids, ['hb891-c1', 'hb891-c2'])
	} finally {
		await client.end()
	}
})

test('HB-891: a synchronous send failure poisons the session for the next tracked send', async () => {
	const rig = makeRig()
	rig.tracked = 'settle'
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		holder.transport.sendThrows = true
		assert.throws(() => client.session.sendNode({ tag: 'iq', attrs: { id: 'hb891-x', type: 'get' } }), (err) => err.message === 'send blew up')
		await assert.rejects(client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'hb891-y', type: 'get' } }), hasCode('session/session-poisoned'))
	} finally {
		await client.end()
	}
})

// ---- HB-886 ---------------------------------------------------------------------

test('HB-886: a second concurrent end() shares the in-flight teardown instead of resolving early', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), flushTimeoutMs: 5000 })
	await client.connect()
	let releaseClose
	const closeGate = new Promise((resolve) => {
		releaseClose = resolve
	})
	let closeCalls = 0
	holder.transport.close = async () => {
		closeCalls += 1
		await closeGate
	}
	let firstDone = false
	let secondDone = false
	const first = client.end().then(() => {
		firstDone = true
	})
	const second = client.end().then(() => {
		secondDone = true
	})
	await sleep(25)
	assert.equal(firstDone, false, 'the first end() is still inside its bounded transport close')
	assert.equal(secondDone, false, 'the second end() must not resolve while the first teardown is still running')
	releaseClose()
	await Promise.all([first, second])
	assert.equal(firstDone, true)
	assert.equal(secondDone, true)
	assert.equal(closeCalls, 1, 'the shared teardown closes the transport exactly once')
	// A later end() after the teardown is the ordinary no-op.
	await client.end()
})

// ---- HB-525 addendum 1 ------------------------------------------------------------

test('HB-525 add. 1: an expected close that is not end() rejects pending queries and recovers the session', async () => {
	const rig = makeRig()
	rig.script = (node) => (node.attrs?.id === 'hb525-stuck' ? undefined : node)
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const query = client.session.query({ tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', id: 'hb525-stuck' } }, 4000)
		query.catch(() => {})
		await sleep(20)
		// The host closes the transport directly (NOT via end()):
		// the rig reports the close as expected.
		await holder.transport.close()
		await assert.rejects(query, hasCode('session/transport-closed'))
		// Recovery was scheduled: a fresh transport connects and the
		// session registers again, instead of the machine claiming
		// `registered` over a dead transport.
		await waitFor(() => rig.connectCount >= 2 && client.session.state() === 'registered')
	} finally {
		await client.end()
	}
})

// ---- HB-721 addendum 2 --------------------------------------------------------------

test('HB-721 add. 2: a pairing transport drop clears the version memo — the reconnect re-resolves', async () => {
	const rig = makeRig()
	let fetchCalls = 0
	const { client, holder } = makeClient(rig, {
		fetchLatestVersion: async () => {
			fetchCalls += 1
			return [2, 3000, 1056665813]
		},
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		assert.equal(fetchCalls, 1, 'the first connect resolves the version once')
		holder.transport.drop()
		await waitFor(() => fetchCalls >= 2)
		assert.equal(client.session.state(), 'awaiting-scan', 'the pairing cycle resumes on the fresh resolution')
	} finally {
		await client.end()
	}
})

// ---- HB-813 addendum 1 ----------------------------------------------------------------

test('HB-813 add. 1: garbage early frames in the handshake chunk close the transport at most twice', async () => {
	const rig = makeRig()
	rig.earlyGarbage = 20
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	await assert.rejects(client.connect(), (err) => err.name === 'SessionError')
	assert.ok(
		(holder.stats.closeCalls ?? 0) <= 2,
		`20 garbage early frames must not amplify close(): got ${holder.stats.closeCalls}`
	)
	await client.end()
})
