// fix314-a2-pairing.test.mjs — Batch A2 regression tests (3.0.14):
// socket connection / pairing snapshot, timer and lifecycle fixes.
//
// HB-948 add. 3: performEnd joins the pairing-window write chain.
// HB-949 add. 1: PairingCodeManager saveChain links are time-bounded.
// HB-1000: concurrent VersionStore.resolve never downgrades.
// HB-542 add. 1 / HB-963 add. 2 / HB-547 add. 3: fractional timers
//   floor at 1 ms instead of killing/spinning/disabling.
// HB-975 add. 4: snapshot creds, stream intro/frame, cipher counter
//   and transport handler validation.
// HB-1004 add. 5/14/32/35/42: getter/mutation snapshots at the
//   socket/pairing boundaries (challenge, identity, provisional,
//   options, close info, rawCreds, window, clock, url, credsStore,
//   newerVersion, payload, backoff factor, noise ephemeral/prologue,
//   saveTimeoutMs, port/host methods, certChain, pairing ref).
// HB-1012: version fetch bodies are cancelled / read under a cap.
// HB-989 add. 1: onNode and FrameReassembler refuse post-dispose use.
// HB-547 add. 5: retryAfterMs clamps to the timer ceiling.
//
// Every test fails without its fix. Offline rigs only.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { WebSocketServer } from 'ws'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseInitiator,
	NoiseResponder,
	PairingMachine,
	STREAM_HEADER,
	TransportCipher,
	buildStreamIntro,
	decodeClientPayload,
	xeddsaSign,
	encodeCertificateDetails,
	extractPairingReference,
	classifyNodeError,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials,
	snapshotCredentials
} from '../dist/esm/kernel/session/index.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { ReconnectTimer, WsTransport, backoffDelay } from '../dist/esm/kernel/transport/index.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { createVersionStore, newerVersion } from '../dist/esm/services/version-store.js'

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}
const waitFor = async (condition, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) return
		await sleep(5)
	}
	throw new Error('waitFor timed out')
}
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))
const isCode = (code) => (err) => err && typeof err.code === 'string' && err.code.endsWith(code) && !(err instanceof TypeError)
const getterSeq = (values) => {
	let index = 0
	return () => values[Math.min(index++, values.length - 1)]
}

// ---- client rig (FakeTransport + real NoiseResponder) ------------------------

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
	return { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), connectCount: 0, payloads: [] }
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
	}
	get state() {
		return this._state
	}
	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
	}
	send(data) {
		if (this._state !== 'open') throw new Error('fake transport not open')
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
				this.rig.payloads.push(decodeClientPayload(finish.clientPayload))
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}
			decodeNode(this.cipher.decrypt(frame))
		}
	}
	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) handler(bytes)
		})
	}
	async close() {
		if (this._state === 'closed') return
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) handler({ code: 1000, reason: 'closed', unexpected: false })
	}
	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) handler({ code: 1006, reason: 'gone', unexpected: true })
	}
	dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}
	onData(handler) {
		this.dataHandlers.add(handler)
		return () => { this.dataHandlers.delete(handler) } // fix1992: void ack; delete() boolean is a refused primitive ack
	}
	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => { this.closeHandlers.delete(handler) } // fix1992: void ack; delete() boolean is a refused primitive ack
	}
	onError(handler) {
		this.errorHandlers.add(handler)
		return () => { this.errorHandlers.delete(handler) } // fix1992: void ack; delete() boolean is a refused primitive ack
	}
}

const registeredRaw = (id = '6281111111111@s.whatsapp.net', registrationId = 1111, name = 'Rig User') => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId,
		me: { id, name }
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

// ---- pairing-code manager rig --------------------------------------------------

// HB-795 add. 43 / HB-625 add. 22: fixture pairs are genuine key pairs (the creds boundary proves them).
const PAIR_A = generateX25519KeyPair()
const PAIR_B = generateX25519KeyPair()
const KEY32 = PAIR_A.privateKey.toString('base64')
const KEY32B = PAIR_B.privateKey.toString('base64')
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

const makeManager = ({ saveImpl, queryImpl, saveTimeoutMs = 60, port, host, ...rest } = {}) => {
	let current = baseCreds()
	const saves = []
	const armed = []
	const manager = new PairingCodeManager({
		port: port ?? {
			query: async (node) => (queryImpl ? queryImpl(node) : helloResponse()),
			sendNode: () => {}
		},
		host: host ?? {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				saves.push(creds)
				if (saveImpl) await saveImpl(creds, saves.length)
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs,
		setTimer: (fn, ms) => {
			armed.push(ms)
			const handle = setTimeout(fn, ms)
			handle.unref?.()
			return handle
		},
		clearTimer: (handle) => clearTimeout(handle),
		...rest
	})
	return {
		manager,
		saves,
		armed,
		get creds() {
			return current
		},
		setCreds: (creds) => {
			current = creds
		}
	}
}

// ---- HB-948 add. 3 -------------------------------------------------------------

test('HB-948 add. 3: end() joins a slow pairing-window write before returning', async () => {
	const rig = makeRig()
	class SlowWindowStore extends MemoryCredsStore {
		async savePairingWindow(window) {
			await sleep(150)
			await super.savePairingWindow(window)
		}
	}
	const store = new SlowWindowStore()
	const { client, holder } = makeClient(rig, { credsStore: store, reconnect: { enabled: false } })
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	holder.transport.drop()
	await flush()
	await client.end()
	const window = await store.loadPairingWindow()
	assert.equal(window?.attempts, 1, 'the burned attempt must be stored before end() returns')
})

// ---- HB-949 add. 1 -------------------------------------------------------------

test('HB-949 add. 1: a never-settling save does not wedge later pairing-code saves', async () => {
	const harness = makeManager({
		saveTimeoutMs: 40,
		saveImpl: async (_creds, call) => {
			if (call === 1) await new Promise(() => {})
		}
	})
	await assert.rejects(() => harness.manager.requestPairingCode('6281234567890'), isCode('creds-save-failed'))
	const code = await harness.manager.requestPairingCode('6281234567890')
	assert.equal(code.length, 8)
	assert.ok(harness.saves.length >= 3, `later saves must reach the store, got ${harness.saves.length}`)
	await harness.manager.dispose()
})

// ---- HB-1000 + HB-1004 add. 32 residu ------------------------------------------

test('HB-1000: concurrent resolve() never downgrades the remembered version', async () => {
	let text
	const storage = {
		read: async () => text,
		write: async (value) => {
			text = value
		}
	}
	const answers = [
		{ delay: 10, version: [2, 3000, 103] },
		{ delay: 40, version: [2, 3000, 102] }
	]
	let call = 0
	const store = createVersionStore({
		storage,
		fetchLatest: async () => {
			const answer = answers[call++]
			await sleep(answer.delay)
			return answer.version
		}
	})
	const [first, second] = await Promise.all([store.resolve(), store.resolve()])
	assert.deepEqual(first, [2, 3000, 103])
	assert.deepEqual(second, [2, 3000, 103])
	assert.deepEqual(await store.remembered(), [2, 3000, 103])
})

test('HB-1004 add. 32: newerVersion returns the sanitized snapshot, not the getter array', () => {
	const changing = [2, 3000, 5]
	let reads = 0
	Object.defineProperty(changing, '2', {
		get: () => (reads++ === 0 ? 5 : -9)
	})
	assert.deepEqual(newerVersion(changing, [2, 3000, 1]), [2, 3000, 5])
})

// ---- HB-542 add. 1 / HB-963 add. 2 / HB-547 add. 3 ------------------------------

test('HB-542 add. 1: fractional keepAliveMs does not kill a healthy connection', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const transport = new WsTransport({ url: `ws://127.0.0.1:${wss.address().port}`, keepAliveMs: 0.5 })
	try {
		await transport.connect()
		await sleep(160)
		assert.equal(transport.state, 'open')
	} finally {
		transport.dispose()
		for (const socket of wss.clients) socket.terminate()
		await new Promise((resolve) => wss.close(resolve))
	}
})

test('HB-963 add. 2: fractional watchdog durations floor at 1ms', () => {
	let now = 10_000
	const bus = new TypedBus()
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 0.4, checkIntervalMs: 0.4, now: () => now })
	now += 0.6
	assert.equal(watchdog.checkNow(), false, 'quiet threshold must be 1ms, not 0.4ms')
	now += 0.6
	assert.equal(watchdog.checkNow(), true)
	watchdog.dispose()
	bus.dispose()
})

test('HB-547 add. 3: fractional partial-frame deadline still expires', async () => {
	let expired = 0
	const reassembler = new FrameReassembler({
		partialFrameTimeoutMs: 0.4,
		onPartialFrameTimeout: () => {
			expired += 1
		}
	})
	assert.equal(reassembler.partialTimeoutPending, false)
	reassembler.push(new Uint8Array([0, 0, 5, 65]))
	assert.equal(reassembler.partialTimeoutPending, true, 'a 0.4ms deadline must arm, not round to disabled')
	await waitFor(() => expired === 1)
	reassembler.dispose()
})

// ---- HB-975 add. 4 ---------------------------------------------------------------

test('HB-975 add. 4: snapshotCredentials rejects short keys, string reg, numeric me.id', () => {
	const good = baseCreds()
	good.me = { id: '6281111111111@s.whatsapp.net' }
	assert.equal(snapshotCredentials(good).registrationId, 42)
	const shortKey = baseCreds()
	shortKey.identityKey = { publicKey: new Uint8Array(1), privateKey: new Uint8Array(32) }
	assert.throws(() => snapshotCredentials(shortKey), isCode('bad-credentials'))
	const stringReg = baseCreds()
	stringReg.registrationId = '42'
	assert.throws(() => snapshotCredentials(stringReg), isCode('bad-credentials'))
	const numericMe = baseCreds()
	numericMe.me = { id: 12345 }
	assert.throws(() => snapshotCredentials(numericMe), isCode('bad-credentials'))
})

test('HB-975 add. 4: intro string and frame null fail structured; cipher counter survives failed encrypt', () => {
	assert.throws(() => buildStreamIntro('abc'), isCode('bad-routing-info'))
	assert.throws(() => frameMessage(null), isCode('bad-frame'))
	const key = Buffer.alloc(32, 7)
	// Batch 3.1.1 amendment (fix1782): equal send/receive keys are
	// refused, so the fixture keys differ per direction.
	const other = Buffer.alloc(32, 8)
	const sender = new TransportCipher(key, other)
	const peer = new TransportCipher(other, key)
	const a = sender.encrypt(new Uint8Array([1]))
	assert.throws(() => sender.encrypt(null), isCode('bad-frame'))
	const b = sender.encrypt(new Uint8Array([2]))
	assert.equal(peer.decrypt(a)[0], 1)
	assert.equal(peer.decrypt(b)[0], 2)
})

test('HB-975 add. 4: WsTransport refuses non-function handlers', () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:1' })
	assert.throws(() => transport.onData('not-a-function'), isCode('bad-handler'))
	assert.throws(() => transport.onClose(null), isCode('bad-handler'))
	assert.equal(transport.handlerCount, 0)
	transport.dispose()
})

// ---- HB-1004 add. 5 --------------------------------------------------------------

test('HB-1004 add. 5: supplyChallenge emits the validated snapshot, not a listener mutation', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	const challenge = { kind: 'qr', value: 'QR-ORIGINAL' }
	const seen = []
	client.events.on('pairingState', () => {
		challenge.value = ''
	})
	client.events.on('qr', (payload) => seen.push(payload.value))
	client.supplyChallenge(challenge)
	assert.deepEqual(seen, ['QR-ORIGINAL'])
	await client.end()
})

test('HB-1004 add. 5: NoiseInitiator identity/payload are snapshotted at construction', async () => {
	const rig = makeRig()
	const identityA = generateX25519KeyPair()
	const identityB = generateX25519KeyPair()
	const payload = { username: 111, passive: true }
	const initiator = new NoiseInitiator({
		identity: identityA,
		prologue: STREAM_HEADER,
		clientPayload: payload,
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0
	})
	// Mutate caller objects between flights.
	identityA.publicKey.set(identityB.publicKey)
	identityA.privateKey.set(identityB.privateKey)
	payload.username = 999
	const responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
	const serverHello = responder.acceptClientHello(initiator.clientHello())
	const finish = initiator.acceptServerHello(serverHello)
	const accepted = responder.acceptClientFinish(finish)
	assert.notDeepEqual([...accepted.clientIdentity], [...identityB.publicKey])
	assert.equal(decodeClientPayload(accepted.clientPayload).username, 111)
})

test('HB-1004 add. 5: provisional pairing-code creds mutated by host mid-query do not leak into the save', async () => {
	let staged
	let current = baseCreds()
	const saves = []
	const manager = new PairingCodeManager({
		port: {
			query: async () => {
				staged.me = { id: '6289999999999@s.whatsapp.net' }
				staged.pairingCode = 'MUTATED1'
				return helloResponse()
			},
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
				if (creds?.pairingCode && !staged) staged = creds
			},
			saveCreds: async (creds) => { saves.push(creds) }, // fix1987: void ack; push() number is a refused primitive ack
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 60
	})
	const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code, 'ABCD2345')
	const saved = saves[saves.length - 1]
	assert.equal(saved.pairingCode, 'ABCD2345')
	assert.equal(saved.me.id, '6281234567890@s.whatsapp.net')
	await manager.dispose()
})

test('HB-1004 add. 5: client payloadOptions/backoff mutations after construction do not apply', async () => {
	const rig = makeRig()
	const payloadOptions = { pushName: 'original-name' }
	const backoff = { baseMs: 60_000, factor: 1, maxMs: 60_000 }
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		payloadOptions,
		reconnect: { enabled: true, backoff }
	})
	payloadOptions.pushName = 'mutated-name'
	backoff.baseMs = 1
	backoff.maxMs = 1
	await client.connect()
	assert.equal(rig.payloads[0].pushName, 'original-name')
	holder.transport.drop()
	await flush()
	await sleep(30)
	assert.equal(rig.connectCount, 1, 'mutated 1ms backoff must not reconnect immediately')
	await client.end()
})

test('HB-1004 add. 5: WsTransport close info mutated by first handler still reconnects', async () => {
	const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
	await new Promise((resolve) => wss.on('listening', resolve))
	const sockets = []
	wss.on('connection', (socket) => sockets.push(socket))
	const transport = new WsTransport({
		url: `ws://127.0.0.1:${wss.address().port}`,
		reconnect: { baseMs: 20, factor: 1, maxMs: 20 }
	})
	const seen = []
	transport.onClose((info) => {
		info.unexpected = false
	})
	transport.onClose((info) => seen.push(info.unexpected))
	try {
		await transport.connect()
		sockets[0].terminate()
		await waitFor(() => sockets.length >= 2)
		assert.deepEqual(seen, [true])
	} finally {
		transport.dispose()
		for (const socket of wss.clients) socket.terminate()
		await new Promise((resolve) => wss.close(resolve))
	}
})

test('HB-1004 add. 5: completePairing registers the creds validated before the transition emit', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	const { client } = makeClient(rig, { credsStore: store, reconnect: { enabled: false } })
	await client.connect()
	const raw = registeredRaw('6281111111111@s.whatsapp.net', 1111)
	client.events.on('pairingState', () => {
		raw.me = { id: '6289999999999@s.whatsapp.net' }
		raw.registrationId = 777
	})
	await client.completePairing(raw)
	assert.equal(client.session.creds().me.id, '6281111111111@s.whatsapp.net')
	assert.equal(client.session.creds().registrationId, 1111)
	assert.equal((await store.load()).registrationId, 1111)
	await client.end()
})

// ---- HB-1004 add. 14 -------------------------------------------------------------

test('HB-1004 add. 14: restoreAttemptWindow and pairing clock snapshot their getters', () => {
	const machine = new PairingMachine()
	const attempts = getterSeq([1, Number.NaN])
	machine.restoreAttemptWindow({
		get attempts() {
			return attempts()
		},
		windowStartedAt: Date.now()
	})
	assert.equal(machine.snapshotAttemptWindow().attempts, 1)
	const now = getterSeq([() => 1000, () => 1000, 42])
	const clocked = new PairingMachine({
		get now() {
			return now()
		}
	})
	clocked.dispatch('begin')
	clocked.dispatch('transport-open')
	clocked.dispatch('handshake-done')
	const result = clocked.dispatch('transport-lost')
	assert.equal(result.state, 'recovering')
	assert.equal(clocked.attempts, 1)
})

test('HB-1004 add. 14: client url/credsStore getters cannot defeat constructor validation', async () => {
	const rig = makeRig()
	const urls = getterSeq(['ws://rig.invalid', 'ws://rig.invalid', ''])
	const captured = []
	const holder = { transport: undefined }
	const client = createClient({
		get url() {
			return urls()
		},
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: (url) => {
			captured.push(url)
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.deepEqual(captured, ['ws://rig.invalid'])
	await client.end()

	const goodStore = new MemoryCredsStore()
	const stores = getterSeq([goodStore, goodStore, {}])
	const storeClient = createClient({
		url: 'ws://rig.invalid',
		get credsStore() {
			return stores()
		},
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		transportFactory: () => new FakeTransport(rig),
		reconnect: { enabled: false }
	})
	await storeClient.connect()
	assert.equal(storeClient.session.state(), 'registered')
	await storeClient.end()
	assert.throws(
		() => createClient({ url: 'ws://rig.invalid', credsStore: {} }),
		(err) => err && err.code === 'config/invalid-creds-store'
	)
})

// ---- HB-1012 ---------------------------------------------------------------------

test('HB-1012: non-ok version body is cancelled and ok body is capped', async () => {
	let cancels = 0
	let textCalls = 0
	const nonOk = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({
			ok: false,
			status: 503,
			text: async () => {
				textCalls += 1
				return ''
			},
			body: {
				cancel: async () => {
					cancels += 1
				}
			}
		})
	})
	assert.equal(nonOk.isLatest, false)
	assert.equal(cancels, 1)
	assert.equal(textCalls, 0)

	const huge = `${'x'.repeat(5 * 1024 * 1024)}"client_revision": 9999999999`
	const capped = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => huge })
	})
	assert.equal(capped.isLatest, false, 'an over-cap body must fall back, not parse')

	let readerCancels = 0
	const streamed = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			text: async () => {
				throw new Error('text() must not be used when a reader exists')
			},
			body: {
				getReader: () => {
					let sent = false
					return {
						read: async () => {
							if (sent) return { done: true }
							sent = true
							return { done: false, value: new TextEncoder().encode('{"client_revision": 1056665814}') }
						},
						cancel: async () => {
							readerCancels += 1
						},
						releaseLock: () => {}
					}
				}
			}
		})
	})
	assert.deepEqual(streamed.version, [2, 3000, 1056665814])
	assert.equal(streamed.isLatest, true)
	assert.equal(readerCancels, 0)
})

// ---- HB-989 add. 1 -----------------------------------------------------------------

test('HB-989 add. 1: onNode refuses post-end and invalid registrations', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { reconnect: { enabled: false } })
	assert.throws(() => client.session.onNode(null, () => {}), isCode('bad-node-handler'))
	assert.throws(() => client.session.onNode('iq', 'not-a-function'), isCode('bad-node-handler'))
	assert.throws(() => client.session.onNode('', () => {}), isCode('bad-node-handler'))
	const off = client.session.onNode('iq', () => {})
	off()
	await client.end()
	assert.throws(() => client.session.onNode('iq', () => {}), isCode('client-closed'))
})

test('HB-989 add. 1: FrameReassembler push/reset after dispose throw structured', () => {
	const reassembler = new FrameReassembler()
	reassembler.dispose()
	assert.throws(() => reassembler.push(frameMessage(new Uint8Array([1, 2]))), isCode('client-closed'))
	assert.throws(() => reassembler.reset(), isCode('client-closed'))
	assert.equal(reassembler.bufferedBytes, 0)
	assert.equal(reassembler.partialTimeoutPending, false)
})

// ---- HB-547 add. 5 -----------------------------------------------------------------

test('HB-547 add. 5: retryAfterMs clamps to the timer ceiling', () => {
	const direct = classifyNodeError({ code: '429', retry_after_ms: '2147483648' })
	assert.equal(direct.retryAfterMs, 2_147_483_647)
	const seconds = classifyNodeError({ code: '429', retry_after: '9007199254740991' })
	assert.equal(seconds.retryAfterMs, 2_147_483_647)
	assert.ok(Number.isSafeInteger(seconds.retryAfterMs))
	const control = classifyNodeError({ code: '429', retry_after: '60' })
	assert.equal(control.retryAfterMs, 60_000)
})

// ---- HB-1004 add. 35 ---------------------------------------------------------------

const payloadCreds = (me) => {
	const creds = baseCreds()
	if (me) creds.me = me
	return creds
}
const registrationMaterial = () => ({
	signedPreKey: { keyId: 7, publicKey: new Uint8Array(32).fill(3), signature: new Uint8Array(64).fill(4) }
})

test('HB-1004 add. 35: composeClientPayload snapshots appVersion/me/passive/signedPreKey getters', () => {
	const appVersions = getterSeq([{ primary: 2, secondary: 3000, tertiary: 5 }, { primary: 2, secondary: 3000, tertiary: 5 }, null])
	const payload = composeClientPayload(payloadCreds({ id: '6281111111111@s.whatsapp.net' }), {
		get appVersion() {
			return appVersions()
		}
	})
	assert.equal(payload.userAgent.appVersion.tertiary, 5)

	const mes = getterSeq([{ id: '6281111111111@s.whatsapp.net' }, { id: 12345 }])
	const creds = payloadCreds()
	Object.defineProperty(creds, 'me', {
		get: () => mes()
	})
	assert.equal(composeClientPayload(creds).username, 6281111111111)

	const passives = getterSeq([false, false, 42])
	const passivePayload = composeClientPayload(payloadCreds({ id: '6281111111111@s.whatsapp.net' }), {
		get passive() {
			return passives()
		}
	})
	assert.equal(passivePayload.passive, false)
	assert.equal(typeof passivePayload.passive, 'boolean')

	const signedPreKeys = getterSeq([registrationMaterial().signedPreKey, registrationMaterial().signedPreKey, null])
	const registration = {
		get signedPreKey() {
			return signedPreKeys()
		}
	}
	const regPayload = composeClientPayload(payloadCreds(), {}, registration)
	assert.ok(regPayload.devicePairingData)
})

test('HB-1004 add. 35: backoff factor getter cannot defeat the sub-1 guard', () => {
	const factors = getterSeq([2, 2, 2, 0.5])
	const delay = backoffDelay(10, {
		baseMs: 1000,
		maxMs: 60_000,
		get factor() {
			return factors()
		}
	})
	assert.equal(delay, 60_000)
	const timer = new ReconnectTimer({ baseMs: 1000, factor: 2, maxMs: 60_000 }, () => {})
	assert.equal(timer.schedule(), 1000)
	timer.stop()
})

test('HB-1004 add. 35: Noise ephemeral/prologue getters snapshot at construction', () => {
	const rig = makeRig()
	const identity = generateX25519KeyPair()
	const ephemeral = generateX25519KeyPair()
	const ephemerals = getterSeq([ephemeral, ephemeral, {}])
	const initiator = new NoiseInitiator({
		identity,
		get ephemeral() {
			return ephemerals()
		},
		prologue: STREAM_HEADER,
		clientPayload: { username: 1, passive: true },
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0
	})
	assert.ok(initiator.clientHello().length > 0)

	const prologues = getterSeq([STREAM_HEADER, 'hello'])
	const responder = new NoiseResponder({
		identity: rig.serverIdentity,
		get prologue() {
			return prologues()
		},
		certChain: rig.certChain
	})
	assert.ok(responder)
	assert.throws(
		() =>
			new NoiseResponder({
				identity: rig.serverIdentity,
				prologue: 'hello',
				certChain: rig.certChain
			}),
		isCode('bad-noise-options')
	)
})

test('HB-1004 add. 35: PairingCodeManager saveTimeoutMs getter cannot store NaN', async () => {
	const saveTimeouts = getterSeq([5000, 5000, 5000, Number.NaN])
	const harness = makeManager({
		saveTimeoutMs: undefined,
		get saveTimeoutMs() {
			return saveTimeouts()
		}
	})
	const code = await harness.manager.requestPairingCode('6281234567890')
	assert.equal(code.length, 8)
	assert.ok(harness.armed.includes(5000), `save race must arm at 5000, armed=${harness.armed}`)
	assert.ok(!harness.armed.some((ms) => Number.isNaN(ms)))
	await harness.manager.dispose()
})

// ---- HB-1004 add. 42 ---------------------------------------------------------------

test('HB-1004 add. 42: PairingCodeManager port/host method getters snapshot bound methods', async () => {
	let current = baseCreds()
	const query = async () => helloResponse()
	const queries = getterSeq([query, 42])
	const isRegistered = () => false
	const registeredSeq = getterSeq([isRegistered, 42])
	const getCreds = () => current
	const getCredsSeq = getterSeq([getCreds, 42])
	const setCreds = (creds) => {
		current = creds
	}
	const setCredsSeq = getterSeq([setCreds, 42])
	const manager = new PairingCodeManager({
		port: {
			get query() {
				return queries()
			},
			sendNode: () => {}
		},
		host: {
			get getCreds() {
				return getCredsSeq()
			},
			get setCreds() {
				return setCredsSeq()
			},
			saveCreds: async () => {},
			get isRegistered() {
				return registeredSeq()
			}
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 60
	})
	const code = await manager.requestPairingCode('6281234567890')
	assert.equal(code.length, 8)
	assert.equal(manager.hasPendingPairing, true)
	await manager.dispose()
})

test('HB-1004 add. 42: NoiseResponder certChain getter snapshots at construction', () => {
	const rig = makeRig()
	const chains = getterSeq([rig.certChain, null])
	const responder = new NoiseResponder({
		identity: rig.serverIdentity,
		prologue: STREAM_HEADER,
		get certChain() {
			return chains()
		}
	})
	const initiator = new NoiseInitiator({
		identity: generateX25519KeyPair(),
		prologue: STREAM_HEADER,
		clientPayload: { username: 1, passive: true },
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0
	})
	const hello = responder.acceptClientHello(initiator.clientHello())
	assert.ok(hello.length > 0)
})

test('HB-1004 add. 42: extractPairingReference reads node content once', () => {
	const contents = getterSeq([Buffer.from('REF123'), 'EVILREF'])
	const refNode = {
		tag: 'ref',
		attrs: {},
		get content() {
			return contents()
		}
	}
	const node = {
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [refNode] }]
	}
	assert.equal(extractPairingReference(node).toString('utf8'), 'REF123')

	const refNode2 = { tag: 'ref', attrs: {}, content: Buffer.from('REF123') }
	const childContents = getterSeq([[refNode2], null])
	const linkNode = {
		tag: 'link_code_companion_reg',
		attrs: {},
		get content() {
			return childContents()
		}
	}
	assert.equal(extractPairingReference({ tag: 'iq', attrs: {}, content: [linkNode] }).toString('utf8'), 'REF123')
})
