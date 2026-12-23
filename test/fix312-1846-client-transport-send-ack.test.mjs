// fix1846 (HB-676 addendum 168): the client send sites
// judged only undefined vs not, so a transport answering
// false/null (its definitive "not written" verdict) noted a
// successful handoff over a spent Noise nonce with no
// poison — sendNode, the tracked fallback, sendTracked and
// the handshake flight alike. A false/null ack now takes
// the throw path (session/send-failed + poison; handshake:
// session/handshake-send-failed). Fully offline.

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
	generateX25519KeyPair
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (condition, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

// The client's timers are deliberately unref'd; hold a
// ref'd keepalive for each test's duration.
const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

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
		// Async-send scripting: 'resolve' returns a
		// fulfilled promise after processing;
		// 'reject-next' rejects the next post-handshake
		// send without delivering it; 'reject-handshake'
		// rejects the first flight.
		asyncSendMode: 'resolve'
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
		this.disposeCalls = 0
		if (rig.useTracked) {
			this.sendTracked = async () => rig.trackedAck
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

		if (this.rig.asyncSendMode === 'reject-handshake' && !this.introChecked) {
			return Promise.reject(new Error('the socket write failed'))
		}

		if (this.rig.asyncSendMode === 'reject-next' && this.cipher) {
			this.rig.asyncSendMode = 'resolve'
			return Promise.reject(new Error('the socket write failed'))
		}

		if (this.rig.asyncSendMode === 'ack-false-handshake' && !this.introChecked) {
			return false
		}

		if (this.rig.asyncSendMode === 'ack-false-next' && this.cipher) {
			this.rig.asyncSendMode = 'resolve'
			return false
		}

		if (this.rig.asyncSendMode === 'ack-null-next' && this.cipher) {
			this.rig.asyncSendMode = 'resolve'
			return Promise.resolve(null)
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

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
		}

		return Promise.resolve()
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
		this.disposeCalls += 1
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
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
}


const probeNode = () => ({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', id: 'probe-1' }, content: [] })

test('fix1846: a sync false transport ack throws send-failed and poisons', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			assert.equal(client.session.state(), 'registered')
			rig.asyncSendMode = 'ack-false-next'
			assert.throws(() => client.session.sendNode(probeNode()), (err) => err?.code === 'session/send-failed')
			await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1846: an async null transport ack poisons instead of reporting success', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			rig.asyncSendMode = 'ack-null-next'
			client.session.sendNode(probeNode())
			await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1846: a tracked send over a false-ack transport rejects send-failed', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			rig.asyncSendMode = 'ack-false-next'
			await assert.rejects(client.session.sendNodeTracked(probeNode()), (err) => err?.code === 'session/send-failed')
			await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

for (const ack of [false, null]) {
	test(`fix1846: sendTracked resolving ${String(ack)} rejects send-failed and poisons`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			rig.useTracked = true
			rig.trackedAck = ack
			const { client } = makeClient(rig, { initialCreds: registeredRaw() })
			try {
				await client.connect()
				await assert.rejects(client.session.sendNodeTracked(probeNode()), (err) => err?.code === 'session/send-failed')
				await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix1846: a false ack on the handshake flight fails the attempt at once', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		rig.asyncSendMode = 'ack-false-handshake'
		const { client } = makeClient(rig, { initialCreds: registeredRaw(), connectTimeoutMs: 3000, reconnect: { enabled: false } })
		try {
			const started = Date.now()
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.ok(Date.now() - started < 2500, 'the attempt failed on the ack, not the handshake timeout')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1846 control: a resolving transport sends and stays healthy', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			await client.session.sendNodeTracked(probeNode())
			client.session.sendNode(probeNode())
			await sleep(150)
			assert.equal(rig.connectCount, 1, 'no poison, no reconnect')
			assert.ok(rig.receivedPlain.some((node) => node.attrs?.id === 'probe-1'))
		} finally {
			await client.end().catch(() => {})
		}
	})
})
