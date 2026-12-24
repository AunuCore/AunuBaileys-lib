// fix2101 (HB-676 addendum 243): the client's shared ack
// predicate judged only primitive/array answers, so a
// transport record answering acknowledged:false or a
// non-empty error on connect or the handshake flight read
// as lawful and the handshake proceeded over a transport
// that said it never connected/sent. It now refuses like
// false/null; void, plain-object, acknowledged:true and
// empty-error records stay lawful. Fully offline.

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
		receivedPlain: []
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
		return this.rig.connectAck
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		if (!this.introChecked && this.rig.handshakeAck !== undefined) {
			const ack = this.rig.handshakeAck
			this.rig.handshakeAck = undefined
			this.introChecked = true
			return ack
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

			this.rig.receivedPlain.push(decodeNode(this.cipher.decrypt(frame)))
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

const makeClient = (rig, extra = {}) => createClient({
	url: 'ws://rig.invalid',
	certRootPublicKey: rig.rootPair.publicKey,
	certRootSerial: 0,
	transportFactory: () => new FakeTransport(rig),
	...extra
})

const throwingAck = {}
Object.defineProperty(throwingAck, 'acknowledged', {
	get() {
		throw new Error('boom')
	}
})

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not connected' }],
	['throwing-acknowledged-getter', throwingAck]
]) {
	test(`fix2101: a transport connect ack of ${label} refuses connect-failed`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			rig.connectAck = ack
			const client = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
			try {
				await assert.rejects(client.connect(), (err) => err?.code === 'session/connect-failed')
				assert.notEqual(client.session.state(), 'registered')
				assert.equal(rig.receivedPlain.length, 0, 'no handshake flight was sent')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})

	test(`fix2101: a sync handshake-send ack of ${label} fails the attempt at once`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			rig.handshakeAck = ack
			const client = makeClient(rig, { initialCreds: registeredRaw(), connectTimeoutMs: 3000, reconnect: { enabled: false } })
			try {
				const started = Date.now()
				await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
				assert.ok(Date.now() - started < 2500, 'the attempt failed on the ack, not the handshake timeout')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix2101 control: void, plain-object, acknowledged-true and empty-error connect acks still register', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { error: '' }]) {
		await withKeepalive(async () => {
			const rig = makeRig()
			rig.connectAck = ack
			const client = makeClient(rig, { initialCreds: registeredRaw() })
			try {
				await client.connect()
				assert.equal(client.session.state(), 'registered')
				await sleep(20)
			} finally {
				await client.end().catch(() => {})
			}
		})
	}
})
