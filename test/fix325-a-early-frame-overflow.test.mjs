// fix325-a-early-frame-overflow.test.mjs — batch 3.0.25
// group A item 256 (HB-535 addendum 1).
//
// A transport that answers synchronously inside send() can
// pipeline more encrypted frames than the pre-cipher early
// queue holds. The overflow used to drop silently: the
// cipher's receive counter never advanced for the dropped
// frames, so the session opened desynchronized and died on
// the next live frame. The overflow now fails the
// handshake structured instead of announcing a fake open.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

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

// Synchronous-answer transport: the finish flight's send()
// delivers the success stanza plus a burst of pipelined
// frames in one chunk, before the client has a cipher.
class BurstTransport {
	constructor(rig, burst) {
		this.rig = rig
		this.burst = burst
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

	deliver(chunk) {
		for (const handler of this.dataHandlers) {
			handler(chunk)
		}
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`burst transport cannot send while ${this._state}`)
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
					const parts = [frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA)))]
					for (let i = 0; i < this.burst; i += 1) {
						parts.push(
							frameMessage(
								this.cipher.encrypt(
									encodeNode({ tag: 'message', attrs: { id: `burst-${i}`, from: '628999@s.whatsapp.net', type: 'text' }, content: [] })
								)
							)
						)
					}

					const total = parts.reduce((sum, part) => sum + part.length, 0)
					const joined = new Uint8Array(total)
					let offset = 0
					for (const part of parts) {
						joined.set(part, offset)
						offset += part.length
					}

					this.deliver(joined)
				}

				continue
			}

			const node = this.cipher.decrypt(frame)
			this.rig.received.push(node)
			this.deliver(frameMessage(this.cipher.encrypt(node)))
		}
	}

	sendTracked(data) {
		this.send(data)
		return Promise.resolve()
	}

	async close() {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of this.closeHandlers) {
			handler({ code: 1000, reason: 'burst transport close' })
		}
	}

	dispose() {
		this._state = 'closed'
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

const makeClient = (burst) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		received: []
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false },
		transportFactory: () => new BurstTransport(rig, burst)
	})
	return { client, rig }
}

test('item 256 / HB-535 add. 1: an early-frame overflow fails the handshake instead of opening desynchronized', async () => {
	const { client } = makeClient(70)
	const opens = []
	client.events.on('connection', (payload) => {
		if (payload.state === 'open') {
			opens.push(payload)
		}
	})
	try {
		await assert.rejects(
			() => client.connect(),
			(err) => err instanceof KernelError && err.code === 'session/handshake-frame-overflow' && err.context?.dropped > 0
		)
		assert.equal(opens.length, 0, 'no fake open over a desynchronized cipher')
		assert.notEqual(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
	}
})

test('item 256 control: a burst inside the queue cap opens registered', async () => {
	const { client } = makeClient(5)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
	}
})
