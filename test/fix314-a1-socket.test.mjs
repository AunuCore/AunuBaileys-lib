// fix314-a1-socket.test.mjs — Batch A1 regression tests (3.0.14):
// socket connection / reconnect / transport lifecycle.
//
// HB-985: ReconnectManager backoff + maxAttempts budget reset after a
//   successful connect (consecutive failures, not lifetime attempts).
// HB-986: WsTransport.send/sendTracked reject non-byte data and wrap
//   synchronous socket errors as TransportError.
// HB-989: WsTransport handler registration after dispose throws, and
//   dispose mid-emit stops delivery to the remaining handlers.
// HB-992: anti-ban WAITING — repeated dangerous (503) closes enter a
//   cooldown wait inside the reconnect loop, surface the waiting
//   state, resume automatically, consume no attempt budget, and
//   dispose cuts the wait; logged-out closes still give up.
// HB-994: WsTransport force-close (peer never answers the close
//   handshake) still notifies onClose exactly once.
// HB-1009: WsTransport.close() continuation must not stamp 'closed'
//   over a replacement connection started by an onClose handler.
// HB-895 add. 6: a host transport.close() that throws synchronously
//   (or returns a non-promise) at a failure-close site still drives
//   recovery; a null close info is normalised, not a raw TypeError.
// HB-895 add. 7: a throwing notePartialFramePending hook neither
//   cancels the framing failure close nor drops a valid frame.
// HB-791 add. 2: a close info whose `unexpected` getter throws is
//   snapshotted as an unexpected close; the loop retries/gives up
//   instead of dying silently.
// HB-547 add. 4: fractional timers below 0.5 ms floor at 1 ms in
//   backoff/watchdog/reconnect-manager sanitizers.
// HB-676 add. 25: async handlers/hooks that reject do not orphan at
//   the bus error hook, ReconnectTimer callback, WsTransport
//   handlers, FrameReassembler timeout callback, or client onNode.
//
// Every test fails without its fix. Offline rigs only: fake manager
// sockets, a loopback ws server, and a fake Noise transport.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { TypedBus } from '../dist/esm/bus/index.js'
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
import { ReconnectTimer, WsTransport, backoffDelay } from '../dist/esm/kernel/transport/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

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

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

// ---- reconnect manager rig ---------------------------------------------------

const makeManagerSocket = (behaviour) => {
	const handlers = { close: new Set(), connection: new Set() }
	return {
		events: {
			on: (event, handler) => {
				handlers[event].add(handler)
				return () => handlers[event].delete(handler)
			}
		},
		connect: async () => {
			if (behaviour.kind === 'fail') {
				if (behaviour.closeInfo) {
					for (const handler of [...handlers.close]) {
						handler(behaviour.closeInfo)
					}
				}

				throw new Error('connect failed')
			}

			queueMicrotask(() => {
				for (const handler of [...handlers.close]) {
					handler(behaviour.closeInfo)
				}
			})
		},
		end: async () => {}
	}
}

const scriptedManager = (behaviours, options = {}) => {
	const delays = []
	const giveUps = []
	let built = 0
	const manager = createReconnectManager({
		connect: () => {
			const behaviour = behaviours[Math.min(built, behaviours.length - 1)]
			built += 1
			return makeManagerSocket(behaviour)
		},
		onGiveUp: (code) => giveUps.push(code),
		sleep: (ms) => {
			delays.push(ms)
			// Yield to the timer queue: an instant-resolved sleep
			// would spin the reconnect loop in microtasks forever.
			return new Promise((resolve) => setImmediate(resolve))
		},
		...options
	})
	return { manager, delays, giveUps, built: () => built }
}

const drop = (code) => ({ kind: 'drop', closeInfo: { code, unexpected: true } })
const fail = (closeInfo) => ({ kind: 'fail', closeInfo })

test('HB-985: backoff resets to the base delay after a successful connect', async () => {
	const { manager, delays } = scriptedManager([fail(), fail(), drop(500), drop(500), drop(500)])
	await manager.start()
	await waitFor(() => delays.length >= 4)
	await manager.dispose()
	assert.deepEqual(delays.slice(0, 4), [1000, 2000, 1000, 1000])
})

test('HB-985: instant connected cycles spend the budget below the stability floor (HB-992 add. 8)', async () => {
	// HB-992 addendum 8 (fix1713): a connect-drop cycle
	// whose session lived ~0 ms earns no streak reset —
	// the charge lands at settlement, so the third cycle
	// spends the last attempt. A session past the floor
	// still resets (fix1713's control).
	const { manager, delays, giveUps, built } = scriptedManager([fail(), fail(), drop(500), drop(500)], { maxAttempts: 3 })
	await manager.start()
	await waitFor(() => giveUps.length >= 1)
	await manager.dispose()
	assert.deepEqual(giveUps, [500])
	assert.equal(built(), 3, 'no cycle past maxAttempts is built')
	assert.equal(manager.attempts, 3)
	assert.deepEqual(delays, [1000, 2000, 1000], 'failures escalate; the connected cycle waits the base delay')
})

test('HB-992: repeated 503 closes enter waiting, then resume automatically', async () => {
	const waiting = []
	const { manager, delays, giveUps } = scriptedManager([drop(503)], {
		antiBan: { threshold: 3, cooldownMs: 5000, windowMs: 60_000 },
		now: () => 1_000_000,
		onWaiting: (info) => waiting.push(info)
	})
	await manager.start()
	await waitFor(() => waiting.length >= 1 && manager.attempts >= 5)
	await manager.dispose()
	assert.equal(waiting[0].code, 503)
	assert.equal(waiting[0].cooldownMs, 5000)
	assert.equal(waiting[0].resumesAt, 1_005_000)
	assert.equal(waiting[0].dangerousCloses, 3)
	// Two ordinary backoffs, then the cooldown wait replaces the third
	// cycle's backoff instead of another hot retry.
	assert.deepEqual(delays.slice(0, 3), [1000, 1000, 5000])
	assert.deepEqual(giveUps, [])
})

test('HB-992: the cooldown wait consumes no attempt budget', async () => {
	// HB-992 addendum 1 supersedes the original expectation here:
	// waiting itself still consumes no budget, but the budget is
	// judged after the wait — attempts may not run past
	// maxAttempts on cooldown cycles (that was the addendum bug:
	// retry forever, onGiveUp never fired).
	const { manager, giveUps } = scriptedManager([fail({ code: 503, unexpected: true })], {
		maxAttempts: 3,
		antiBan: { threshold: 2, cooldownMs: 5000, windowMs: 60_000 },
		now: () => 2_000_000
	})
	await manager.start()
	await waitFor(() => giveUps.length >= 1)
	assert.deepEqual(giveUps, [503])
	assert.equal(manager.attempts, 3)
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('HB-992: dispose cuts the cooldown wait and clears the waiting state', async () => {
	let built = 0
	const manager = createReconnectManager({
		connect: () => {
			built += 1
			return makeManagerSocket(drop(503))
		},
		antiBan: { threshold: 1, cooldownMs: 60_000, windowMs: 60_000 }
	})
	await manager.start()
	await waitFor(() => manager.waiting !== undefined)
	assert.equal(manager.waiting.code, 503)
	assert.equal(manager.waiting.cooldownMs, 60_000)
	assert.ok(manager.waiting.resumesAt > Date.now())
	await manager.dispose()
	assert.equal(manager.waiting, undefined)
	assert.equal(manager.running, false)
	await sleep(60)
	assert.equal(built, 1)
})

test('HB-992: a logged-out close still gives up instead of waiting', async () => {
	const waiting = []
	const { manager, giveUps } = scriptedManager([drop(401)], {
		isLoggedOutClose: (info) => info.code === 401,
		antiBan: { threshold: 1, cooldownMs: 5000, windowMs: 60_000, codes: [401, 503] },
		onWaiting: (info) => waiting.push(info)
	})
	await manager.start()
	await waitFor(() => giveUps.length >= 1)
	assert.deepEqual(giveUps, [401])
	assert.deepEqual(waiting, [])
	assert.equal(manager.attempts, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('HB-791 add. 2: a throwing unexpected getter is snapshotted, loop gives up cleanly', async () => {
	const evil = {}
	Object.defineProperty(evil, 'unexpected', {
		get() {
			throw new Error('getter boom')
		}
	})
	const { manager, giveUps } = scriptedManager([fail(evil)], { maxAttempts: 1 })
	const started = manager.start()
	await waitFor(() => giveUps.length >= 1)
	assert.equal(manager.running, false)
	assert.equal(manager.attempts, 1)
	await manager.dispose()
	await started
})

test('HB-547 add. 4: fractional backoff/watchdog timers floor at 1ms', async () => {
	assert.equal(backoffDelay(0, { baseMs: 0.4, factor: 1 }), 1)
	assert.equal(backoffDelay(5, { baseMs: 1000, factor: 2, maxMs: 0.4 }), 1)
	const timer = new ReconnectTimer({ baseMs: 0.4, factor: 1, maxMs: 0.4 }, () => {})
	assert.equal(timer.schedule(), 1)
	timer.stop()

	let now = 10_000
	const bus = new TypedBus()
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 0.4, checkIntervalMs: 0.4, now: () => now })
	now += 0.6
	assert.equal(watchdog.checkNow(), false)
	now += 0.6
	assert.equal(watchdog.checkNow(), true)
	watchdog.dispose()
	bus.dispose()
})

test('HB-676 add. 25: async bus error hook and ReconnectTimer callback do not orphan', async () => {
	const before = unhandled
	const bus = new TypedBus(async () => {
		throw new Error('hook boom')
	})
	bus.on('ping', () => {
		throw new Error('listener boom')
	})
	bus.emit('ping', {})
	await flush()
	assert.equal(bus.listenerErrorCount, 1)
	bus.dispose()

	const timer = new ReconnectTimer({ baseMs: 1, factor: 1, maxMs: 1 }, async () => {
		throw new Error('callback boom')
	})
	timer.schedule()
	await sleep(30)
	timer.stop()
	await flush()
	assert.equal(unhandled, before)
})

test('HB-676 add. 25: async FrameReassembler timeout callback does not orphan', async () => {
	const before = unhandled
	let calls = 0
	const reassembler = new FrameReassembler({
		partialFrameTimeoutMs: 5,
		onPartialFrameTimeout: async () => {
			calls += 1
			throw new Error('timeout hook boom')
		}
	})
	// Header promises a 10-byte frame; only 2 payload bytes arrive.
	reassembler.push(new Uint8Array([0, 0, 10, 1, 2]))
	await waitFor(() => calls >= 1)
	await flush()
	assert.equal(unhandled, before)
	reassembler.dispose()
})

// ---- ws transport rig --------------------------------------------------------

const startWsServer = async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const sockets = []
	wss.on('connection', (socket) => sockets.push(socket))
	return {
		url: `ws://127.0.0.1:${wss.address().port}`,
		sockets,
		async close() {
			for (const client of wss.clients) {
				client.terminate()
			}

			await new Promise((resolve) => wss.close(resolve))
		}
	}
}

test('HB-986: WsTransport.send/sendTracked reject non-byte data as TransportError', async () => {
	const rig = await startWsServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		for (const bad of [{}, 'hello', 123, null]) {
			assert.throws(
				() => transport.send(bad),
				(err) => err.name === 'TransportError' && err.code === 'transport/bad-data'
			)
			await assert.rejects(
				() => transport.sendTracked(bad),
				(err) => err.name === 'TransportError' && err.code === 'transport/bad-data'
			)
		}

		transport.send(new Uint8Array([1, 2, 3]))
		await transport.sendTracked(new Uint8Array([4]))
		await transport.close()
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('HB-989: registration after dispose throws; dispose mid-emit stops delivery', async () => {
	const rig = await startWsServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		let second = 0
		transport.onData(() => transport.dispose())
		transport.onData(() => {
			second += 1
		})
		rig.sockets[0].send(new Uint8Array([9]))
		await waitFor(() => transport.handlerCount === 0)
		assert.equal(second, 0)
		assert.equal(transport.handlerCount, 0)
		for (const register of ['onData', 'onClose', 'onError']) {
			assert.throws(
				() => transport[register](() => {}),
				(err) => err.name === 'TransportError' && err.code === 'transport/disposed'
			)
		}
	} finally {
		await rig.close()
	}
})

test('HB-676 add. 25: async WsTransport data handler does not orphan or starve others', async () => {
	const rig = await startWsServer()
	try {
		const before = unhandled
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		let second = 0
		transport.onData(async () => {
			throw new Error('handler boom')
		})
		transport.onData(() => {
			second += 1
		})
		rig.sockets[0].send(new Uint8Array([7]))
		await waitFor(() => second >= 1)
		await flush()
		assert.equal(unhandled, before)
		await transport.close()
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('HB-994: force-close against a blackholed peer still notifies onClose once', async () => {
	const rig = await startWsServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		const closes = []
		transport.onClose((info) => closes.push(info))
		// Blackhole: the peer never reads, so it never answers the
		// close handshake and the force timer has to fire.
		rig.sockets[0]._socket.pause()
		await transport.close()
		assert.equal(closes.length, 1)
		assert.equal(closes[0].code, 1006)
		assert.equal(transport.state, 'closed')
		transport.dispose()
	} finally {
		await rig.close()
	}
})

test('HB-1009: onClose handler reconnect is not stamped closed by close() continuation', async () => {
	const rig = await startWsServer()
	try {
		const transport = new WsTransport({ url: rig.url })
		await transport.connect()
		let replacement
		transport.onClose(() => {
			if (!replacement) {
				replacement = transport.connect().catch((err) => err)
			}
		})
		await transport.close()
		const settled = await replacement
		assert.equal(settled, undefined)
		assert.equal(transport.state, 'open')
		assert.equal(rig.sockets.length, 2)
		transport.send(new Uint8Array([1]))
		transport.dispose()
	} finally {
		await rig.close()
	}
})

// ---- client rig --------------------------------------------------------------

const FAR_FUTURE = 4_102_444_800

const makeClientRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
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
	return { rootPair, serverIdentity, certChain: { leaf, intermediate } }
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		this.closeCalls = 0
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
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

			decodeNode(this.cipher.decrypt(frame))
		}
	}

	async sendTracked(data) {
		this.send(data)
	}

	inject(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
	}

	deliver(bytes) {
		for (const handler of [...this.dataHandlers]) {
			handler(bytes)
		}
	}

	async close() {
		this.closeCalls += 1
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	dropWith(info) {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler(info)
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

const makeClient = (rig) => {
	const transports = []
	const events = []
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } },
		transportFactory: () => {
			const transport = new FakeTransport(rig)
			transports.push(transport)
			return transport
		}
	})
	client.events.on('close', (info) => events.push(['close', info]))
	client.events.on('connection', (info) => events.push(['connection', info]))
	return { client, transports, events }
}

test('HB-895 add. 6: synchronous transport.close() throw at failure close still recovers', async () => {
	const rig = makeClientRig()
	const { client, transports, events } = makeClient(rig)
	try {
		await client.connect()
		const transport = transports[0]
		transport.close = () => {
			throw new Error('close boom')
		}
		// Oversized frame header: framing fails, failure close runs.
		transport.deliver(new Uint8Array([0xff, 0xff, 0xff]))
		await waitFor(() => transports.length >= 2)
		assert.ok(events.some(([kind]) => kind === 'close'))
	} finally {
		await client.end()
	}
})

test('HB-895 add. 6: null close info is normalised and recovery runs', async () => {
	const rig = makeClientRig()
	const { client, transports, events } = makeClient(rig)
	try {
		await client.connect()
		transports[0].dropWith(null)
		await waitFor(() => transports.length >= 2)
		const close = events.find(([kind]) => kind === 'close')
		assert.equal(close[1].unexpected, true)
	} finally {
		await client.end()
	}
})

test('HB-895 add. 7: throwing notePartialFramePending neither drops frames nor cancels failure close', async () => {
	const rig = makeClientRig()
	const { client, transports } = makeClient(rig)
	try {
		await client.connect()
		const transport = transports[0]
		transport.notePartialFramePending = () => {
			throw new Error('hook boom')
		}
		let routed = 0
		client.onNode('receipt', () => {
			routed += 1
		})
		transport.inject({ tag: 'receipt', attrs: { id: 'r1' } })
		assert.equal(routed, 1)
		transport.deliver(new Uint8Array([0xff, 0xff, 0xff]))
		await waitFor(() => transports.length >= 2)
		assert.ok(transport.closeCalls >= 1)
	} finally {
		await client.end()
	}
})

test('HB-676 add. 25: async client onNode handler does not orphan', async () => {
	const rig = makeClientRig()
	const { client, transports } = makeClient(rig)
	try {
		const before = unhandled
		await client.connect()
		let routed = 0
		client.onNode('receipt', async () => {
			routed += 1
			throw new Error('node handler boom')
		})
		transports[0].inject({ tag: 'receipt', attrs: { id: 'r2' } })
		await flush()
		assert.equal(routed, 1)
		assert.equal(unhandled, before)
	} finally {
		await client.end()
	}
})
