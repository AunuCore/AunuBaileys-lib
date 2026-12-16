// fix321-sendnode-async-write-poison.test.mjs — HB-891 add. 4.
// Plain sendNode poisoned only on a synchronous handoff throw: an
// asynchronous write failure (socket callback error) spent the
// frame's nonce, the next frame was undecryptable at the peer, and
// the client kept reporting success on a desynchronized stream.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { TransportError } from '../dist/esm/kernel/errors.js'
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

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

class FakeTransport {
	constructor(rig, stats) {
		this.rig = rig
		this.stats = stats
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		this.failNextAsync = false
		this.aeadFailures = 0
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new TransportError('not-open', `fake transport cannot send while ${this._state}`)
		}

		if (this.failNextAsync && this.cipher) {
			// The write fails asynchronously: send() returns as if
			// the frame left, the frame never reaches the peer, and
			// the failure surfaces later through onError — the
			// socket-callback shape.
			this.failNextAsync = false
			queueMicrotask(() => {
				for (const handler of [...this.errorHandlers]) {
					handler(new TransportError('send-failed', 'async write failed'))
				}
			})
			return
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

			let node
			try {
				node = decodeNode(this.cipher.decrypt(frame))
			} catch {
				this.aeadFailures += 1
				continue
			}
			this.rig.receivedPlain.push(node)
			if (node.tag === 'iq' && node.attrs?.id) {
				this.deliver(
					frameMessage(
						this.cipher.encrypt(
							encodeNode({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })
						)
					)
				)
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
		this.stats.closeCalls = (this.stats.closeCalls ?? 0) + 1
		if (this._state === 'closed') {
			return
		}
		this._state = 'closed'
		setTimeout(() => {
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		}, 0)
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

test('HB-891 add. 4: an async write failure poisons the send stream', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity), receivedPlain: [] }
	const holder = { transport: undefined, stats: {} }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new FakeTransport(rig, holder.stats)
			return holder.transport
		},
		initialCreds: registeredRaw(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await sleep(150)
		const transport = holder.transport
		// Frame 1 departs and decrypts at the peer.
		client.session.sendNode({ tag: 'presence', attrs: { type: 'available' } })
		// Frame 2 fails its write asynchronously; sendNode returns.
		transport.failNextAsync = true
		client.session.sendNode({ tag: 'presence', attrs: { type: 'available' } })
		await sleep(50)
		// Frame 3 must refuse: the stream desynchronized when frame
		// 2's nonce was spent without delivery.
		assert.throws(
			() => client.session.sendNode({ tag: 'presence', attrs: { type: 'available' } }),
			(err) => err && typeof err.code === 'string' && (err.code === 'session/session-poisoned' || err.code === 'session/not-open')
		)
		assert.ok((holder.stats.closeCalls ?? 0) >= 1, 'the poison path closes the transport for re-handshake')
		assert.equal(transport.aeadFailures, 0, 'no undecryptable frame was sent into the dead stream')
	} finally {
		await client.end().catch(() => {})
	}
})
