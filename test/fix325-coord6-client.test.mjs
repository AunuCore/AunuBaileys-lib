// fix325-coord6-client.test.mjs — batch 3.0.25 COORD6
// items 335 (HB-1026 add. 5), 337 (HB-542 add. 5), 338
// (HB-542 add. 6). Trials fail without the fixes;
// controls pin the healthy paths.

import assert from 'node:assert/strict'
import test, { mock } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const unregisteredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	}
}

const replyIq = (node) =>
	node.tag === 'iq' && node.attrs?.id
		? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
		: undefined

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [{ tag: 'pair-device', attrs: {}, content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
})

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

const makeStore = () => {
	const store = {
		saved: undefined,
		load: async () => store.saved,
		save: async (creds) => {
			store.saved = creds
		},
		clear: async () => {
			store.saved = undefined
		}
	}
	return store
}

const makeClient = (rig, store, extra = {}) =>
	createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false },
		...extra
	})

// Synchronous in-process transport rig (the fix303 pattern):
// stanzas in rig.earlyStanzas are delivered inside the
// client's finish send(), before its cipher exists, so they
// park in the early-frame queue and are both handled before
// the session opens — the exact window item 335 lives in.
const FAR_FUTURE = 4_102_444_800
const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

class SyncTransport {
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
			throw new Error(`sync transport cannot send while ${this._state}`)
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

				this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				for (const stanza of this.rig.earlyStanzas) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(stanza))))
				}

				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
			const reply = replyIq(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		for (const handler of [...this.dataHandlers]) {
			handler(bytes)
		}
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

const makeSyncRig = (earlyStanzas) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), receivedPlain: [], earlyStanzas }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		credsStore: makeStore(),
		initialCreds: unregisteredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false },
		transportFactory: () => new SyncTransport(rig)
	})
	return { rig, client }
}

const pairDeviceResults = (rig) =>
	rig.receivedPlain.filter((node) => node.tag === 'iq' && node.attrs?.type === 'result' && (node.attrs?.id === 'PD1' || node.attrs?.id === 'PD2')).map((node) => node.attrs.id)

// ---- item 335: pre-open pair-device iq queue -----------------------------------------------------

test('item 335: two pair-device iqs before open both get their result, oldest first', async () => {
	const { rig, client } = makeSyncRig([pairDeviceStanza('PD1', ['ref-one']), pairDeviceStanza('PD2', ['ref-two'])])
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	try {
		await client.connect()
		await waitFor(() => qrs.length >= 1, 'the QR chain starts from the early pair-devices')
		await waitFor(() => pairDeviceResults(rig).length >= 2, 'both owed results are sent at open')
		assert.deepEqual(pairDeviceResults(rig), ['PD1', 'PD2'], 'the first pre-open iq is not overwritten by the second')
	} finally {
		await client.end().catch(() => {})
	}
})

test('item 335 control: a single pre-open pair-device iq still gets its result', async () => {
	const { rig, client } = makeSyncRig([pairDeviceStanza('PD1', ['ref-one'])])
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	try {
		await client.connect()
		await waitFor(() => qrs.length >= 1, 'the QR issues')
		await waitFor(() => pairDeviceResults(rig).length >= 1, 'the owed result is sent')
		assert.deepEqual(pairDeviceResults(rig), ['PD1'])
	} finally {
		await client.end().catch(() => {})
	}
})

// ---- item 337: qrTimeoutMs ceiling ---------------------------------------------------------------

const qrLifetime = async (qrTimeoutMs) => {
	const rig = await startFakeServer({ script: replyIq })
	const client = makeClient(rig, makeStore(), { initialCreds: unregisteredRaw(), qrTimeoutMs })
	const seen = []
	client.events.on('qr', (payload) => seen.push({ lifetimeMs: payload.expiresAt - Date.now(), value: payload.value }))
	try {
		await client.connect()
		await pushNode(rig, pairDeviceStanza('PD-QR', ['ref-qr']))
		await waitFor(() => seen.length >= 1, 'the QR issues')
		return seen[0].lifetimeMs
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
}

test('item 337: an absurd qrTimeoutMs is capped at the first-ref lifetime', async () => {
	const lifetimeMs = await qrLifetime(3_600_000)
	assert.ok(lifetimeMs <= 60_000, `the advertised lifetime is capped, got ${lifetimeMs}ms`)
	assert.ok(lifetimeMs >= 59_000, `the cap is the 60 s first-ref lifetime, got ${lifetimeMs}ms`)
})

test('item 337 control: a qrTimeoutMs inside the ceiling is honoured', async () => {
	const lifetimeMs = await qrLifetime(5000)
	assert.ok(lifetimeMs <= 5000 && lifetimeMs >= 4000, `the pinned 5 s lifetime stands, got ${lifetimeMs}ms`)
})

// ---- item 338: bound timeout ceilings ------------------------------------------------------------

test('item 338: an absurd credsLoadTimeoutMs is capped at five minutes', async () => {
	const store = {
		load: () => new Promise(() => {}),
		save: async () => {},
		clear: async () => {}
	}
	const client = createClient({
		url: 'wss://example.test/ws',
		credsStore: store,
		credsLoadTimeoutMs: 86_400_000,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	const flush = async () => {
		for (let i = 0; i < 5; i++) {
			await new Promise((resolve) => setImmediate(resolve))
		}
	}

	mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
	try {
		let outcome = 'pending'
		let failure
		const connecting = client.connect().then(
			() => {
				outcome = 'resolved'
			},
			(err) => {
				outcome = err?.code ?? 'raw'
				failure = err
			}
		)
		await flush()
		mock.timers.tick(299_999)
		await flush()
		assert.equal(outcome, 'pending', 'the capped bound has not fired early')
		for (let round = 0; round < 20 && outcome === 'pending'; round++) {
			mock.timers.tick(60_000)
			await flush()
		}

		assert.equal(outcome, 'session/creds-load-timeout', 'the capped bound fires instead of parking connect() for a day')
		assert.ok(String(failure?.message ?? '').includes('300000ms'), `the verdict names the capped bound, got: ${failure?.message}`)
		await connecting
	} finally {
		mock.timers.reset()
		await client.end().catch(() => {})
	}
})

test('item 338 control: a credsLoadTimeoutMs inside the ceiling is honoured as-is', async () => {
	// The creds-load bound timer is unref'd; hold a ref'd
	// keepalive so the event loop cannot drain before it
	// fires on fast runners (cancelledByParent in CI).
	const keepalive = setInterval(() => {}, 1000)
	const store = {
		load: () => new Promise(() => {}),
		save: async () => {},
		clear: async () => {}
	}
	const client = createClient({
		url: 'wss://example.test/ws',
		credsStore: store,
		credsLoadTimeoutMs: 50,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err.code === 'session/creds-load-timeout' && String(err.message).includes('50ms')
		)
	} finally {
		clearInterval(keepalive)
		await client.end().catch(() => {})
	}
})
