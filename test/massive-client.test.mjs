// Massive-update client hunt regression tests: defects found by the
// static audit of src/client (concurrent pairing completion, pre-key
// pass ordering, end()-during-connect resurrection window, tracked-send
// thenable guard, empty query ids, payload null guards). Every test
// here was proven to FAIL against the pre-fix build and pass after.
//
// The rig mirrors test/followup-client.test.mjs: a FakeTransport whose
// server side is the real NoiseResponder, fully offline.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { stubSignalProvider } from './helpers/signal-provider.mjs'
import test from 'node:test'

import { composeClientPayload, createClient } from '../dist/esm/client/index.js'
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
		uploads: []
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
		reconnect: { enabled: false },
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
}

// ---- concurrent completePairing -------------------------------------------

test('fix: a second concurrent completePairing is refused pairing-in-progress; exactly one creds event and one store write win', async () => {
	const rig = makeRig()
	let releaseSave
	const gate = new Promise((resolve) => {
		releaseSave = resolve
	})
	class GatedStore extends MemoryCredsStore {
		async save(creds) {
			await gate
			return super.save(creds)
		}
	}
	const store = new GatedStore()
	const { client } = makeClient(rig, { credsStore: store })
	let credsEvents = 0
	client.events.on('creds', () => {
		credsEvents += 1
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		const first = registeredRaw()
		const second = registeredRaw()
		second.me = { id: '6299999@s.whatsapp.net', name: 'Second' }
		const p1 = client.completePairing(first)
		p1.catch(() => {})
		const p2 = client.completePairing(second)
		p2.catch(() => {})
		// The refusal must land at once, while the first call is still
		// parked inside its store write — never by waiting on the
		// second call to settle: without the guard the second call
		// parks behind the same gate, and awaiting it before releasing
		// the gate would deadlock this test instead of failing it.
		await sleep(50)
		const p2Early = await Promise.race([
			p2.then(() => 'resolved').catch((err) => err.code ?? err.name),
			sleep(100).then(() => 'still-pending')
		])
		assert.equal(
			p2Early,
			'session/pairing-in-progress',
			'the second call must be refused at once, not parked behind the first save'
		)
		releaseSave()
		await p1
		assert.equal(client.session.state(), 'registered')
		assert.equal(credsEvents, 1, 'the creds event fires exactly once')
		assert.equal(client.session.creds()?.me?.id, first.me.id)
		assert.equal((await store.load())?.me?.id, first.me.id, 'the first completion owns the store, not the refused one')
	} finally {
		releaseSave()
		await client.end()
	}
})

test('control: completePairing can still be retried after a failed save (the in-flight guard clears on settle)', async () => {
	const rig = makeRig()
	class FailOnceStore extends MemoryCredsStore {
		constructor() {
			super()
			this.failuresLeft = 1
		}

		async save(creds) {
			if (this.failuresLeft > 0) {
				this.failuresLeft -= 1
				throw new Error('rig store write failure')
			}

			return super.save(creds)
		}
	}
	const store = new FailOnceStore()
	const { client } = makeClient(rig, { credsStore: store })
	try {
		await client.connect()
		await assert.rejects(
			() => client.completePairing(registeredRaw()),
			(err) => err.name === 'SessionError' && err.code === 'session/creds-save-failed'
		)
		assert.equal(client.session.state(), 'validating')
		await client.completePairing(registeredRaw())
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end()
	}
})

// ---- pre-key pass ordering --------------------------------------------------

test('fix: concurrent rotateSignedPreKey calls upload their bundles in mint order, never stale-last', async () => {
	const rig = makeRig()
	rig.script = (node) => {
		if (node.tag !== 'iq') {
			return undefined
		}

		if (node.attrs?.type === 'set') {
			rig.uploads.push(node)
			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result' } }
		}

		const child = Array.isArray(node.content) ? node.content[0] : undefined
		if (node.attrs?.type === 'get' && child?.tag === 'count') {
			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result' }, content: [{ tag: 'count', attrs: { value: '50' } }] }
		}

		return undefined
	}
	const idKey = generateX25519KeyPair()
	let mintSeq = 0
	// HB-789 add. 4: full provider surface; the mint-order bundle is the rig's.
	const stubProvider = stubSignalProvider({
		async identityKeyPair() {
			return { publicKey: idKey.publicKey, privateKey: idKey.privateKey }
		},
		async registrationId() {
			return 777
		},
		async ownPreKeyBundle(options) {
			const mine = ++mintSeq
			// The FIRST rotation mints slowly: without serialization its
			// upload lands after the second rotation's upload.
			if (options.rotateSignedPreKey && mine === 1) {
				await sleep(60)
			}

			return {
				signedPreKey: {
					keyId: 100 + mine,
					keyPair: { publicKey: idKey.publicKey, privateKey: idKey.privateKey },
					signature: new Uint8Array(64)
				},
				preKeys: [],
				signedPreKeyChanged: true
			}
		}
	})
	const { client } = makeClient(rig, { initialCreds: registeredRaw(), signalProvider: stubProvider })
	try {
		await client.connect()
		// Let the registration replenishment pass settle (count 50 is
		// sufficient, so it uploads nothing), then reset the counters.
		await sleep(30)
		rig.uploads.length = 0
		mintSeq = 0
		await Promise.all([client.rotateSignedPreKey(), client.rotateSignedPreKey()])
		assert.equal(rig.uploads.length, 2)
		const uploadedKeyIds = rig.uploads.map((stanza) => {
			const skey = stanza.content.find((child) => child.tag === 'skey')
			const idNode = skey.content.find((child) => child.tag === 'id')
			return idNode.content[2]
		})
		assert.deepEqual(uploadedKeyIds, [101, 102], 'uploads must land in mint order; a stale signed pre-key must never be uploaded last')
	} finally {
		await client.end()
	}
})

// ---- end() during a pending transport connect --------------------------------

test('fix: end() during a deferred transport connect kills the attempt — no handshake frame is sent and connect rejects client-closed promptly', async () => {
	const rig = makeRig()
	let ended = false
	const sendsAfterEnd = []
	class SlowTransport extends FakeTransport {
		async connect() {
			await sleep(40)
			this._state = 'open'
			this.rig.connectCount += 1
		}

		send(data) {
			if (ended) {
				sendsAfterEnd.push(data.length)
			}

			try {
				super.send(data)
			} catch {
				// the transport was disposed by end(); the send outcome
				// is not what this test measures
			}
		}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		reconnect: { enabled: false },
		connectTimeoutMs: 2000,
		initialCreds: registeredRaw(),
		transportFactory: () => new SlowTransport(rig)
	})
	const startedAt = Date.now()
	const pending = client.connect()
	pending.catch(() => {})
	await sleep(10)
	await client.end()
	ended = true
	await assert.rejects(pending, (err) => err.name === 'SessionError' && err.code === 'session/client-closed')
	assert.ok(Date.now() - startedAt < 1000, 'the attempt must settle with the transport connect, not with the 2s handshake timeout')
	assert.equal(sendsAfterEnd.length, 0, 'no handshake frame may be sent after end()')
	assert.equal(client.session.state(), 'closed')
})

// ---- tracked-send thenable guard ----------------------------------------------

test('fix: sendNodeTracked rejects with a structured send-failed when sendTracked returns a non-promise', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		holder.transport.sendTracked = () => undefined
		await assert.rejects(
			() => client.session.sendNodeTracked({ tag: 'iq', attrs: {} }),
			(err) => err.name === 'SessionError' && err.code === 'session/send-failed'
		)
	} finally {
		await client.end()
	}
})

// ---- empty query id --------------------------------------------------------------

test('fix: a query with an empty-string id is assigned a generated id and resolves on the echo', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const reply = await client.session.query({ tag: 'iq', attrs: { id: '', type: 'get' } }, 1000)
		assert.equal(reply.tag, 'iq')
		assert.ok(typeof reply.attrs.id === 'string' && reply.attrs.id.length > 0, 'the wire stanza carries the generated id')
	} finally {
		await client.end()
	}
})

// ---- payload null guards ------------------------------------------------------------

test('fix: composeClientPayload rejects a null appVersion and null options with a structured error', () => {
	const creds = normalizeCredentials(registeredRaw())
	assert.throws(
		() => composeClientPayload(creds, { appVersion: null }),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-client-payload-options'
	)
	// HB-975 addendum 29: a present null options value is
	// refused; only an omitted one defaults.
	assert.throws(
		() => composeClientPayload(creds, null),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-client-payload-options'
	)
	const payload = composeClientPayload(creds)
	// HB-715: registered credentials compose a login payload — passive
	// defaults to true under the corrected composition semantics.
	assert.equal(payload.passive, true)
	assert.equal(payload.username, 6212345)
})
