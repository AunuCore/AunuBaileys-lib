// fix332-fix1663-transport-async-send — HB-891
// addendum 9 (batch 3.0.32 item 95): Transport.send
// is typed void, but an async host send is type-legal
// (a Promise<void> satisfies a void return) — all
// three send sites discarded the result, so a write
// failing asynchronously spent its Noise nonce,
// reported success, orphaned its rejection, and
// desynchronized the stream with no poison (the
// tracked fallback resolved at handoff; a handshake
// flight waited out the full handshake timeout). A
// returned thenable is now adopted at every site:
// fulfilment notes the handoff, rejection poisons
// exactly like the synchronous throw.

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

test('a tracked send over an async-rejecting transport fails send-failed and poisons', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			assert.equal(client.session.state(), 'registered')
			rig.asyncSendMode = 'reject-next'
			await assert.rejects(client.session.sendNodeTracked(probeNode()), (err) => err?.code === 'session/send-failed')
			// The poison failure-close drives the
			// re-handshake recovery: a fresh transport
			// connects instead of the desynced stream
			// reporting later sends as successes.
			await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('a plain send over an async-rejecting transport poisons instead of reporting success', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			assert.equal(client.session.state(), 'registered')
			rig.asyncSendMode = 'reject-next'
			client.session.sendNode(probeNode())
			await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('a handshake flight failing asynchronously fails the attempt at once', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		rig.asyncSendMode = 'reject-handshake'
		const { client } = makeClient(rig, { initialCreds: registeredRaw(), connectTimeoutMs: 3000, reconnect: { enabled: false } })
		try {
			const started = Date.now()
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
			assert.ok(Date.now() - started < 2500, 'the attempt failed on the write verdict, not the handshake timeout')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('control: an async-resolving transport sends and stays healthy', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			assert.equal(client.session.state(), 'registered')
			await client.session.sendNodeTracked(probeNode())
			client.session.sendNode(probeNode())
			await sleep(150)
			assert.equal(rig.connectCount, 1, 'no poison, no reconnect')
			assert.ok(rig.receivedPlain.some((node) => node.attrs?.id === 'probe-1'), 'the frames reached the server')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
