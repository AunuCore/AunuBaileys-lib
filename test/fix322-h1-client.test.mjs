// fix322-h1-client.test.mjs — Batch 3.0.22 group H1 (client/session).
//
// HB-611 add. 3: finishPairing refuses creds without `me` instead of
// promoting to registered without an identity.
// HB-1028 add. 1: the first challenge issuance is not a reissue —
// 7 QR / 4 code emissions per attempt (initial + capped reissues).
// HB-1053: terminal server codes (401/403/411/440) go straight to
// failed with a server-revoked cause; transient codes reconnect.
// HB-982 add. 105: supplyChallenge caps the value at 4096 chars and
// requires expiresAt to be a future epoch-ms time.
// HB-987 add. 1: dispose() inside the history set emit does not arm
// the pause timer that would fire stale after a restart.
// HB-690 add. 3: sends are refused from the first teardown step of
// end(), not only after teardown completes.
// HB-1035 add. 14 (3.0.22): identical account_sync dirty marks
// coalesce — one clean per mark, monotonic persistence preserved.
// HB-1004 add. 193 (query facet): query() turns throwing node
// accessors into a session/bad-query-node rejection, never a
// synchronous raw throw.
//
// Every test fails without its fix. Offline rigs only: the
// fake-server rig for registered sessions, a FakeTransport +
// NoiseResponder rig for the pairing surface, and the history
// pipeline driven directly with golden proto bytes.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { deflateSync } from 'node:zlib'
import test, { after } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { decodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	PairingMachine,
	ProtoWriter,
	STREAM_HEADER,
	decodeClientPayload,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const hasCode = (code) => (err) => err && err.code === code && !(err instanceof TypeError)

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

// ---- registered-session rig (fake server) -----------------------------------

const registeredCreds = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
		...extra
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}

	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}

	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}

	return replyIq(node)
}

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

const startRegistered = async (credsExtra = {}, options = {}) => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(credsExtra),
		reconnect: { enabled: false },
		...options
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	return { rig, client }
}

// ---- pairing rig (FakeTransport + NoiseResponder) ----------------------------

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

const makePairingRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), payloads: [] }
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
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error('fake transport not open')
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

const startPairing = async (options = {}) => {
	const rig = makePairingRig()
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => new FakeTransport(rig),
		reconnect: { enabled: false },
		...options
	})
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return { rig, client }
}

const pairingRaw = (withMe) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 1111,
		...(withMe ? { me: { id: '6281111111111@s.whatsapp.net', name: 'Rig User' } } : {})
	}
}

// ---- HB-611 addendum 3 --------------------------------------------------------

test('HB-611 add.3: completePairing without me refuses bad-credentials and never registers', async () => {
	const store = new MemoryCredsStore()
	const { client } = await startPairing({ credsStore: store })
	try {
		await assert.rejects(client.completePairing(pairingRaw(false)), hasCode('session/bad-credentials'))
		assert.equal(client.session.state(), 'awaiting-scan', 'a refused completion leaves the machine awaiting, not registered')
		const stored = await store.load()
		assert.equal(stored?.me, undefined, 'no registered identity was persisted by the refused completion')
		// Control: the same completion WITH the server-issued identity registers.
		await client.completePairing(pairingRaw(true))
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.session.creds().me.id, '6281111111111@s.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
	}
})

// ---- HB-1028 addendum 1 -------------------------------------------------------

test('HB-1028 add.1: the machine emits the initial challenge plus the full reissue cap (7 QR / 4 code)', () => {
	const machine = new PairingMachine()
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	for (let i = 0; i < 7; i += 1) {
		machine.dispatch('challenge-reissued')
	}

	assert.equal(machine.qrReissues, 6, 'seven QR emissions spend exactly the 6-reissue budget')
	assert.throws(() => machine.dispatch('challenge-reissued'), hasCode('session/challenge-reissue-exhausted'))
	machine.dispatch('begin')
	assert.equal(machine.state, 'awaiting-code')
	for (let i = 0; i < 4; i += 1) {
		machine.dispatch('challenge-reissued')
	}

	assert.equal(machine.codeReissues, 3, 'four code emissions spend exactly the 3-reissue budget')
	assert.throws(() => machine.dispatch('challenge-reissued'), hasCode('session/challenge-reissue-exhausted'))
})

test('HB-1028 add.1: supplyChallenge emits seven QR challenges before the budget refuses', async () => {
	const { client } = await startPairing()
	try {
		const seen = []
		client.events.on('qr', (payload) => seen.push(payload.value))
		for (let i = 0; i < 7; i += 1) {
			client.supplyChallenge({ kind: 'qr', value: `QR-${i}` })
		}

		assert.deepEqual(seen, ['QR-0', 'QR-1', 'QR-2', 'QR-3', 'QR-4', 'QR-5', 'QR-6'])
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'QR-7' }), hasCode('session/challenge-reissue-exhausted'))
		assert.equal(seen.length, 7, 'the refused eighth challenge emitted nothing')
	} finally {
		await client.end().catch(() => {})
	}
})

// ---- HB-982 addendum 105 ------------------------------------------------------

test('HB-982 add.105: supplyChallenge caps the value and requires a future epoch-ms expiry', async () => {
	const { client } = await startPairing()
	try {
		const seen = []
		client.events.on('qr', (payload) => seen.push(payload))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'x'.repeat(100_000) }), hasCode('session/bad-challenge'))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'x'.repeat(4097) }), hasCode('session/bad-challenge'))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'QR', expiresAt: -5 }), hasCode('session/bad-challenge'))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'QR', expiresAt: Date.now() - 1000 }), hasCode('session/bad-challenge'))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'QR', expiresAt: Date.now() + 0.5 }), hasCode('session/bad-challenge'))
		assert.throws(() => client.supplyChallenge({ kind: 'qr', value: 'QR', expiresAt: 9_999_999_999_999 }), hasCode('session/bad-challenge'))
		assert.deepEqual(seen, [], 'no refused challenge was emitted')
		const expiresAt = Date.now() + 60_000
		client.supplyChallenge({ kind: 'qr', value: 'x'.repeat(4096), expiresAt })
		assert.equal(seen.length, 1, 'a challenge at the cap with a live expiry still emits')
		assert.equal(seen[0].expiresAt, expiresAt)
	} finally {
		await client.end().catch(() => {})
	}
})

// ---- HB-1053 ------------------------------------------------------------------

test('HB-1053: a terminal 401 failure goes straight to failed and never reconnects', async () => {
	const { rig, client } = await startRegistered({}, { reconnect: { enabled: true } })
	try {
		const connections = []
		client.events.on('connection', (payload) => connections.push(payload))
		await pushNode(rig, { tag: 'failure', attrs: { reason: '401' } })
		await waitFor(() => client.session.state() === 'failed', 'terminal failure drives the machine to failed')
		assert.ok(
			connections.some((payload) => payload.state === 'closed' && payload.reason === 'server-revoked-401'),
			`the closed announcement names the revocation: ${JSON.stringify(connections)}`
		)
		await sleep(600)
		assert.equal(rig.connections.length, 1, 'no reconnect transport was built for a revoked session')
		assert.equal(client.session.state(), 'failed')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1053: a transient 408 failure still reconnects and re-registers', async () => {
	const { rig, client } = await startRegistered({}, { reconnect: { enabled: true } })
	try {
		await pushNode(rig, { tag: 'failure', attrs: { reason: '408' } })
		await waitFor(() => rig.connections.length >= 2, 'transient failure builds a reconnect transport', 15000)
		await waitFor(() => client.session.state() === 'registered', 'the reconnect re-registers the session', 15000)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-690 addendum 3 --------------------------------------------------------

test('HB-690 add.3: sendNode/query refuse from the first teardown step of end()', async () => {
	const { rig, client } = await startRegistered()
	try {
		const framesBefore = rig.receivedNodes.length
		const ending = client.end()
		assert.throws(
			() => client.session.sendNode({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get' }, content: [{ tag: 'ping', attrs: {} }] }),
			hasCode('session/not-open'),
			'a send issued after end() was called is refused, not put on the wire'
		)
		await assert.rejects(
			client.session.query({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get' }, content: [{ tag: 'ping', attrs: {} }] }),
			hasCode('session/not-open')
		)
		await ending
		await sleep(100)
		const leaked = rig.receivedNodes.slice(framesBefore).filter((node) => node.content?.[0]?.tag === 'ping')
		assert.deepEqual(leaked, [], 'no frame from the teardown window reached the wire')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-1035 addendum 14 (3.0.22) ---------------------------------------------

const dirtyCleans = (rig) =>
	rig.receivedNodes.filter(
		(node) => node.tag === 'iq' && node.attrs?.xmlns === 'urn:xmpp:whatsapp:dirty' && node.content?.[0]?.tag === 'clean'
	)

const pushDirty = (rig, timestamp) =>
	pushNode(rig, {
		tag: 'ib',
		attrs: {},
		content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: String(timestamp) } }]
	})

test('HB-1035 add.14: twenty identical account_sync marks draw exactly one clean', async () => {
	const { rig, client } = await startRegistered({ lastAccountSyncTimestamp: 1000 })
	try {
		for (let i = 0; i < 20; i += 1) {
			await pushDirty(rig, 2000)
		}

		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 2000, 'the coalesced mark persists')
		await sleep(400)
		const cleans = dirtyCleans(rig)
		assert.equal(cleans.length, 1, `identical marks coalesce into one clean, got ${cleans.length}`)
		assert.equal(cleans[0].content[0].attrs?.timestamp, '1000', 'the one clean vouches for the previous mark')
		// A newer mark still answers, and an identical replay inside the window does not re-clean.
		await pushDirty(rig, 3000)
		await waitFor(() => client.creds()?.lastAccountSyncTimestamp === 3000, 'the newer mark persists')
		await pushDirty(rig, 3000)
		await sleep(400)
		const after = dirtyCleans(rig)
		assert.equal(after.length, 2, 'the newer mark drew its clean; the identical replay drew none')
		assert.equal(after[1].content[0].attrs?.timestamp, '2000', 'monotonic progression: the second clean vouches for mark 2000')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-1004 addendum 193 (query facet) ---------------------------------------

test('HB-1004 add.193: query() rejects bad-query-node for throwing node accessors instead of throwing raw', async () => {
	const { rig, client } = await startRegistered()
	try {
		// Let registration housekeeping settle so the frame count
		// below measures only what the bad nodes could leak.
		let framesBefore = rig.receivedNodes.length
		for (;;) {
			await sleep(200)
			if (rig.receivedNodes.length === framesBefore) {
				break
			}

			framesBefore = rig.receivedNodes.length
		}
		const badAttrs = {
			tag: 'iq',
			get attrs() {
				throw new Error('boom-attrs')
			}
		}
		const badTag = {
			attrs: [],
			get tag() {
				throw new Error('boom-tag')
			}
		}
		const throwingValueAttrs = {}
		Object.defineProperty(throwingValueAttrs, 'id', {
			enumerable: true,
			get() {
				throw new Error('boom-value')
			}
		})
		const badValue = { tag: 'iq', attrs: throwingValueAttrs }
		const badSpread = new Proxy(
			{ tag: 'iq', attrs: {} },
			{
				ownKeys() {
					throw new Error('boom-ownkeys')
				}
			}
		)
		for (const node of [badAttrs, badTag, badValue, badSpread]) {
			const pending = client.session.query(node)
			assert.equal(typeof pending.then, 'function', 'query() returns a promise instead of throwing synchronously')
			await assert.rejects(pending, hasCode('session/bad-query-node'))
		}

		await sleep(100)
		assert.equal(rig.receivedNodes.length, framesBefore, 'no frame was built from an unreadable node')
		// Control: a readable node still queries through the real path.
		const reply = await client.session.query({
			tag: 'iq',
			attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
			content: [{ tag: 'ping', attrs: {} }]
		})
		assert.equal(reply.attrs.type, 'result')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-987 addendum 1 --------------------------------------------------------

const buildHistorySync = ({ syncType, chunkOrder, progress }) => {
	const writer = new ProtoWriter()
	if (syncType !== undefined) {
		writer.varintField(1, syncType)
	}

	if (chunkOrder !== undefined) {
		writer.varintField(5, chunkOrder)
	}

	if (progress !== undefined) {
		writer.varintField(6, progress)
	}

	return writer.finish()
}

const recentNotification = () => ({
	syncType: 3,
	chunkOrder: 1,
	initialHistBootstrapInlinePayload: deflateSync(buildHistorySync({ syncType: 3, chunkOrder: 1, progress: 40 }))
})

test('HB-987 add.1: dispose inside the set emit arms no pause timer for the next run', async () => {
	const bus = new TypedBus()
	const statuses = []
	bus.on('messaging-history.status', (payload) => statuses.push(payload))
	const service = new HistorySyncService({ bus, pausedTimeoutMs: 40 })
	bus.on('messaging-history.set', () => {
		service.dispose()
	})
	const handled = await service.handleNotification({ notification: recentNotification(), fromMe: true })
	assert.equal(handled, true, 'the chunk was processed and emitted before the dispose')
	service.start()
	await sleep(120)
	assert.deepEqual(statuses, [], 'no stale paused verdict fires in the restarted run')
	service.dispose()
})

test('HB-987 add.1 control: without the mid-emit dispose the pause verdict still fires', async () => {
	const bus = new TypedBus()
	const statuses = []
	bus.on('messaging-history.status', (payload) => statuses.push(payload))
	const service = new HistorySyncService({ bus, pausedTimeoutMs: 40 })
	await service.handleNotification({ notification: recentNotification(), fromMe: true })
	await sleep(120)
	assert.deepEqual(statuses, [{ syncType: 3, status: 'paused', explicit: false }])
	service.dispose()
})
