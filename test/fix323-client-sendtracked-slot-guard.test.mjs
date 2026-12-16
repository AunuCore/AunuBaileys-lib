// fix323-client-sendtracked-slot-guard.test.mjs — HB-891 addendum 5.
//
// dispatchTrackedSend read the transport's sendTracked slot for
// its verdict outside every try, after encryption had spent the
// Noise nonce. A throwing getter escaped raw to sendNodeTracked's
// catch, which settled the send WITHOUT poisoning: the encrypted
// frame never reached the peer, the send counter ran one ahead,
// and every later frame failed AEAD at the peer while this client
// reported success. The slot is now read once, inside a guard,
// and the one reading serves both verdict and call; an unreadable
// slot settles and poisons exactly like a failed write.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { TransportError } from '../dist/esm/kernel/errors.js'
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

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
		this.aeadFailures = 0
		this.sendTrackedReads = 0
		this.armSendTrackedThrow = false
	}

	get state() {
		return this._state
	}

	get sendTracked() {
		this.sendTrackedReads += 1
		if (this.armSendTrackedThrow) {
			throw new TypeError('sendTracked getter boom')
		}

		return async (bytes) => {
			this.send(bytes)
		}
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new TransportError('not-open', `fake transport cannot send while ${this._state}`)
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
				const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
				const content =
					child === 'digest'
						? [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }]
						: child === 'count'
							? [{ tag: 'count', attrs: { value: '50' } }]
							: child === 'props'
								? [{ tag: 'props', attrs: { hash: 'hash-1' } }]
								: []
				this.deliver(
					frameMessage(
						this.cipher.encrypt(
							encodeNode({
								tag: 'iq',
								attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
								content
							})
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

const startRegistered = async () => {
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
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	await sleep(150)
	return { rig, client, holder }
}

test('HB-891 add. 5: a throwing sendTracked getter settles structured and poisons the stream', async () => {
	const { rig, client, holder } = await startRegistered()
	try {
		const transport = holder.transport
		// Control: a healthy tracked send departs, decrypts at the
		// peer, and reads the slot exactly once.
		await client.session.sendNodeTracked({ tag: 'presence', attrs: { type: 'available' } })
		assert.ok(rig.receivedPlain.some((node) => node.tag === 'presence'), 'the control frame reached the peer')
		assert.equal(transport.sendTrackedReads, 1, 'one slot reading serves verdict and call')
		assert.equal(transport.aeadFailures, 0)
		// The getter turns hostile after the session is open.
		transport.armSendTrackedThrow = true
		await assert.rejects(
			client.session.sendNodeTracked({ tag: 'presence', attrs: { type: 'available' } }),
			(err) => err && err.code === 'session/send-failed' && !(err instanceof TypeError),
			'the unreadable slot is a structured send failure, never the raw getter throw'
		)
		await waitFor(() => (holder.stats.closeCalls ?? 0) >= 1, 'the poison path closes the transport for re-handshake')
		assert.equal(transport.aeadFailures, 0, 'no frame was sent into the desynchronized stream')
		assert.throws(
			() => client.session.sendNode({ tag: 'presence', attrs: { type: 'available' } }),
			(err) => err && typeof err.code === 'string' && (err.code === 'session/session-poisoned' || err.code === 'session/not-open'),
			'the next send refuses instead of reporting success on a desynced stream'
		)
	} finally {
		await client.end().catch(() => {})
	}
})
