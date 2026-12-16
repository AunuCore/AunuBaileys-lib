// fix325-coord14-client-pairing.test.mjs — batch 3.0.25
// COORD14 items 400 (HB-628 add. 1), 401 (HB-891 add. 7),
// 402 (HB-982 add. 145), 403 (HB-982 add. 146),
// 404 (HB-676 add. 144), 405 (HB-676 add. 145).
//
// 400: cancel/dispose during the resetRollback wait was
// lost — the in-flight guard sat after the await, so a
// pending pairing was born after dispose() returned.
// 401: the single sendingQueryId slot was cleared by a
// re-entrant inner query, masking the outer query's
// send-failed verdict as transport-closed.
// 402/403: a non-32-byte certRootPublicKey and an http:
// url passed client construction and burned the pairing
// budget per attempt.
// 404: session/send-timeout carried no mayStillDeliver.
// 405: ReconnectTimer and FrameReassembler pre-read `then`
// before settleThenable, consuming a flipping getter's one
// function answer so the callback's rejection orphaned.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { ReconnectTimer } from '../dist/esm/kernel/transport/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : '(no code)')
const outcomeOf = (promise) => promise.then(() => '(resolved)', (err) => codeOf(err))

const waitFor = async (condition, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`waitFor timed out waiting for ${label}`)
}

// ---- item 400 / HB-628 addendum 1 ---------------------------------------------

const PAIR_A = generateX25519KeyPair()
const PAIR_B = generateX25519KeyPair()

const baseCreds = () =>
	normalizeCredentials({
		identityKey: { public: PAIR_A.publicKey, private: PAIR_A.privateKey },
		noiseKey: { public: PAIR_B.publicKey, private: PAIR_B.privateKey },
		registrationId: 42
	})

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
		}
	]
})

const makeManager = () => {
	let current = baseCreds()
	const saves = []
	let saveGate = undefined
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
				saves.push(creds)
				if (saveGate !== undefined) {
					await saveGate
				}
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 60_000,
		setTimer: (fn, ms) => {
			const handle = setTimeout(fn, ms)
			handle.unref?.()
			return handle
		},
		clearTimer: (handle) => clearTimeout(handle)
	})
	return {
		manager,
		saves,
		gateSaves: () => {
			let release
			saveGate = new Promise((resolve) => {
				release = resolve
			})
			return release
		}
	}
}

test('item 400: a cancel inside the resetRollback wait is honoured — no pending is born', async () => {
	const { manager, gateSaves } = makeManager()
	const firstCode = await manager.requestPairingCode('6281234567890')
	assert.equal(manager.pendingCode, firstCode)

	const release = gateSaves()
	manager.resetPendingPairing()
	// The reset rollback save is gated: the next request is
	// parked inside the resetRollback wait.
	const second = manager.requestPairingCode('6281234567890')
	const secondOutcome = outcomeOf(second)
	await sleep(20)
	assert.equal(await manager.cancelPairingCode(), true, 'the parked request is in flight and cancellable')
	release()
	assert.equal(await secondOutcome, 'session/pairing-cancelled', 'the cancelled request refuses instead of completing')
	assert.equal(manager.pendingCode, undefined, 'no pending pairing was born for the cancelled request')
	await manager.dispose()
})

test('item 400: dispose inside the resetRollback wait leaves no pending behind', async () => {
	const { manager, gateSaves } = makeManager()
	await manager.requestPairingCode('6281234567890')
	const release = gateSaves()
	manager.resetPendingPairing()
	const second = manager.requestPairingCode('6281234567890')
	const secondOutcome = outcomeOf(second)
	await sleep(20)
	const disposing = manager.dispose()
	release()
	await disposing
	const outcome = await secondOutcome
	assert.ok(outcome === 'session/pairing-cancelled' || outcome === 'session/client-closed', `the parked request refused, got ${outcome}`)
	assert.equal(manager.pendingCode, undefined, 'dispose returned with no pending pairing alive')
})

test('item 400 control: a request after a landed reset still completes', async () => {
	const { manager } = makeManager()
	await manager.requestPairingCode('6281234567890')
	manager.resetPendingPairing()
	const code = await manager.requestPairingCode('6281234567890')
	assert.equal(manager.pendingCode, code)
	await manager.dispose()
})

// ---- client rig (items 401, 404) -----------------------------------------------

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
		receivedPlain: [],
		script: (node) => node,
		tracked: undefined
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
		this.trackedCalls = []
		if (rig.tracked === 'scripted') {
			this.sendTracked = (data) => {
				this.trackedCalls.push(data)
				return new Promise(() => {})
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

				const finish = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}

				continue
			}

			let node
			try {
				node = decodeNode(this.cipher.decrypt(frame))
			} catch {
				// A real peer drops a frame it cannot decrypt
				// (the outer frame of item 401 never left, so
				// the inner frame's nonce is one ahead) — the
				// send itself still succeeded at the socket.
				continue
			}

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
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: false },
		...extra
	})
	return { client, holder }
}

const watchPrekeyPass = (client) => {
	let seen = false
	const off = client.events.on('prekeys.upload', () => {
		seen = true
	})
	return async () => {
		await waitFor(() => seen, 'the post-connect pre-key pass settled', 30_000)
		off()
	}
}

const startRegistered = async (rig, extra = {}) => {
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), ...extra })
	const awaitPrekeyPass = watchPrekeyPass(client)
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	await awaitPrekeyPass()
	return { client, holder }
}

// ---- item 401 / HB-891 addendum 7 ---------------------------------------------

test('item 401: a re-entrant inner query does not mask the outer query send-failed verdict', async () => {
	const rig = makeRig()
	const { client, holder } = await startRegistered(rig)
	try {
		const transport = holder.transport
		const realSend = transport.send.bind(transport)
		let reentered = false
		let innerOutcome
		// The transport's send synchronously runs an inner
		// query (the stanza-handler re-entrancy shape), then
		// the OUTER send throws. The poison close lands
		// synchronously (FakeTransport.close fires inline).
		transport.send = (data) => {
			if (!reentered) {
				reentered = true
				innerOutcome = outcomeOf(client.session.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'coord14-inner' }, content: [] }, 5000))
				throw new Error('write boom')
			}

			return realSend(data)
		}
		const outerOutcome = outcomeOf(client.session.query({ tag: 'iq', attrs: { type: 'get', xmlns: 'coord14-outer' }, content: [] }, 5000))
		assert.equal(await outerOutcome, 'session/send-failed', 'the outer query settles with its real send failure, not transport-closed')
		assert.ok(innerOutcome !== undefined, 'the inner query ran inside the outer send')
		const innerCode = await innerOutcome
		assert.ok(
			innerCode === '(resolved)' || innerCode === 'session/transport-closed' || innerCode === 'session/session-poisoned',
			`the inner query settled structurally, got ${innerCode}`
		)
	} finally {
		await client.end().catch(() => {})
	}
})

// ---- item 404 / HB-676 addendum 144 -------------------------------------------

test('item 404: the send-timeout verdict carries mayStillDeliver', async () => {
	const rig = makeRig()
	rig.tracked = 'scripted'
	const { client, holder } = await startRegistered(rig, { sendTimeoutMs: 100 })
	try {
		const pending = client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'coord14-timeout', type: 'get' } })
		await waitFor(() => holder.transport.trackedCalls.length >= 1, 'the write was handed off')
		await assert.rejects(
			pending,
			(err) => err instanceof KernelError && err.code === 'session/send-timeout' && err.context?.mayStillDeliver === true && err.context?.timeoutMs === 100,
			'the frame was handed to sendTracked, so the verdict warns it may still deliver'
		)
	} finally {
		await client.end().catch(() => {})
	}
})

// ---- items 402/403 / HB-982 addenda 145/146 -----------------------------------

test('item 402: a certRootPublicKey that is not 32 bytes refuses construction', () => {
	assert.throws(() => createClient({ url: 'ws://127.0.0.1:1', certRootPublicKey: new Uint8Array(31) }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'ws://127.0.0.1:1', certRootPublicKey: new Uint8Array(33) }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'ws://127.0.0.1:1', certRootPublicKey: new Uint8Array(0) }), hasCode('config/bad-client-options'))
})

test('item 403: an http: or unparseable url refuses construction', () => {
	assert.throws(() => createClient({ url: 'http://127.0.0.1:9' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'https://example.com/ws' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'ftp://example.com/x' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: '::not-a-url::' }), hasCode('config/bad-client-options'))
})

test('items 402/403 control: a 32-byte root key and a ws: url construct cleanly', async () => {
	const client = createClient({
		url: 'wss://127.0.0.1:1/ws',
		certRootPublicKey: new Uint8Array(32).fill(7),
		certRootSerial: 0,
		reconnect: { enabled: false }
	})
	await client.end()
})

// ---- item 405 / HB-676 addendum 145 -------------------------------------------

/** A thenable whose `then` getter flips: function on the first read, gone afterwards; its then() hands back a rejected promise. */
const flippingThenable = () => {
	const probe = { reads: 0, calls: 0 }
	const thenable = {}
	Object.defineProperty(thenable, 'then', {
		get() {
			probe.reads += 1
			if (probe.reads > 1) {
				return undefined
			}

			return () => {
				probe.calls += 1
				return Promise.reject(new Error('orphan bait'))
			}
		}
	})
	return { thenable, probe }
}

const countUnhandled = () => {
	const seen = []
	const listener = (reason) => seen.push(reason)
	process.on('unhandledRejection', listener)
	return {
		seen,
		stop: () => process.off('unhandledRejection', listener)
	}
}

test('item 405: ReconnectTimer settles a flipping-then callback through one read', async () => {
	const { thenable, probe } = flippingThenable()
	const unhandled = countUnhandled()
	try {
		const timer = new ReconnectTimer({ baseMs: 10, factor: 1, maxMs: 10 }, () => thenable)
		timer.schedule()
		await waitFor(() => probe.calls === 1, 'the callback then() ran')
		await sleep(60)
		assert.equal(probe.reads, 1, 'then was read exactly once — no pre-read consumed the function answer')
		assert.equal(unhandled.seen.length, 0, 'the rejected promise then() returned was settled, not orphaned')
		timer.stop()
	} finally {
		unhandled.stop()
	}
})

test('item 405: FrameReassembler settles a flipping-then timeout callback through one read', async () => {
	const { thenable, probe } = flippingThenable()
	const unhandled = countUnhandled()
	try {
		const reassembler = new FrameReassembler({
			partialFrameTimeoutMs: 30,
			onPartialFrameTimeout: () => thenable
		})
		reassembler.push(new Uint8Array([0, 0]))
		await waitFor(() => probe.calls === 1, 'the timeout callback then() ran')
		await sleep(60)
		assert.equal(probe.reads, 1, 'then was read exactly once — no pre-read consumed the function answer')
		assert.equal(unhandled.seen.length, 0, 'the rejected promise then() returned was settled, not orphaned')
		reassembler.dispose()
	} finally {
		unhandled.stop()
	}
})

test('item 405 control: a plain rejected promise from either callback still settles silently', async () => {
	const unhandled = countUnhandled()
	try {
		const timer = new ReconnectTimer({ baseMs: 10, factor: 1, maxMs: 10 }, () => Promise.reject(new Error('plain rejection')))
		timer.schedule()
		await sleep(80)
		assert.equal(unhandled.seen.length, 0)
		timer.stop()
	} finally {
		unhandled.stop()
	}
})
