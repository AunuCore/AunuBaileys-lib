// fix2586 (HB-676 addendum 290): a lawful close ack inside
// a Promise carrying a definitive field was read as closed
// in one call, because only the settled ack was judged,
// never the Promise container adoption discards. The
// container now takes the same refused verdict as the
// error-only ack: one retry, then transport-close-failed
// with the transport retained. Fully offline.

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
		this.closeCalls = 0
		if (rig.useTracked) {
			this.sendTracked = () => {
				rig.trackedCalls = (rig.trackedCalls ?? 0) + 1
				return rig.trackedAck
			}
		}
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


	applyClose(unexpected) {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected })
		}
	}

	drop() {
		this.applyClose(true)
	}

	applyDispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	close() {
		this.closeCalls += 1
		const scripted = this.rig.closeScript?.shift()
		if (scripted) {
			if (scripted.throws) {
				throw new Error('close boom')
			}

			if (scripted.effect) {
				this.applyClose(false)
			}

			return scripted.ack
		}

		this.applyClose(false)
		return undefined
	}

	dispose() {
		this.disposeCalls += 1
		const scripted = this.rig.disposeScript?.shift()
		if (scripted) {
			if (scripted.throws) {
				throw new Error('dispose boom')
			}

			if (scripted.effect) {
				this.applyDispose()
			}

			return scripted.ack
		}

		this.applyDispose()
		return undefined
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

const SPELLINGS = [
	['error', { error: 'not closed' }],
	['errors', { errors: [{ message: 'not closed' }] }],
	['acknowledged-false', { acknowledged: false }]
]
const definitivePromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

for (const [label, fields] of SPELLINGS) {
	test(`fix2586: a close ack in a definitive ${label} Promise refuses end() after one retry`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
			try {
				await client.connect()
				assert.equal(client.session.state(), 'registered')
				rig.closeScript = [{ ack: definitivePromise({}, fields) }, { ack: definitivePromise({}, fields) }]
				await assert.rejects(client.end(), (err) => err?.code === 'session/transport-close-failed')
				assert.equal(holder.transport.closeCalls, 2, 'close retried exactly once')
				assert.notEqual(client.session.state(), 'closed', 'no closed transition over a live transport')
				// The retained transport is retried by a later
				// end() once it answers lawfully.
				await client.end()
				assert.equal(client.session.state(), 'closed')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix2586 control: a plain Promise close ack ends cleanly in one call', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.closeScript = [{ ack: Promise.resolve({}), effect: true }]
			await client.end()
			assert.equal(holder.transport.closeCalls, 1)
			assert.equal(client.session.state(), 'closed')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2586 control: empty definitive fields on the Promise stay lawful', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.closeScript = [{ ack: definitivePromise({}, { error: 0, errors: [], acknowledged: true }), effect: true }]
			await client.end()
			assert.equal(holder.transport.closeCalls, 1)
			assert.equal(client.session.state(), 'closed')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2586 control: an empty-string error on the Promise stays lawful', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.closeScript = [{ ack: definitivePromise({}, { error: '' }), effect: true }]
			await client.end()
			assert.equal(holder.transport.closeCalls, 1)
			assert.equal(client.session.state(), 'closed')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2586 contrast: an error-only close ack keeps the retry and refusal', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.closeScript = [{ ack: Promise.resolve({ error: 'not closed' }) }, { ack: Promise.resolve({ error: 'not closed' }) }]
			await assert.rejects(client.end(), (err) => err?.code === 'session/transport-close-failed')
			assert.equal(holder.transport.closeCalls, 2, 'close retried exactly once')
			await client.end()
			assert.equal(client.session.state(), 'closed')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
