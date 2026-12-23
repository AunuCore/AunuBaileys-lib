// fix1944 (HB-676 addendum 199): performEnd discarded the
// transport close/dispose acks, so a transport answering
// false/null (or any primitive/array ack) stayed live under
// a client that transitioned closed and emitted a clean
// close. A refused ack now retries once; a refusal that
// stands rejects end() with session/transport-close-failed
// before the closed transition, retaining the transport so
// a later end() retries the teardown. The synchronous
// cleanup paths judge their teardown acks the same way
// (one retry). Void/object acks and throws keep the old
// verdicts. Fully offline.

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
			this.sendTracked = async () => rig.trackedAck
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



const ACK_CASES = [
	['zero', 0],
	['empty-string', ''],
	['err-string', 'ERR'],
	['true', true],
	['nan', Number.NaN],
	['array', []],
	['false', false],
	['null', null]
]

for (const [label, ack] of ACK_CASES) {
	test(`fix1944: close/dispose acks of ${label} refuse end() after one retry, no clean close`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
			const closes = []
			client.events.on('close', (payload) => closes.push(payload))
			try {
				await client.connect()
				assert.equal(client.session.state(), 'registered')
				rig.closeScript = [{ ack }, { ack }]
				rig.disposeScript = [{ ack }, { ack }]
				await assert.rejects(client.end(), (err) => err?.code === 'session/transport-close-failed')
				assert.equal(holder.transport.closeCalls, 2, 'close retried exactly once')
				assert.equal(holder.transport.disposeCalls, 2, 'dispose retried exactly once')
				assert.equal(holder.transport.state, 'open', 'the transport is still live')
				assert.notEqual(client.session.state(), 'closed', 'no closed transition over a live transport')
				assert.equal(closes.length, 0, 'no clean close event')
				// The retained transport is retried by a later
				// end() once it answers lawfully.
				await client.end()
				assert.equal(client.session.state(), 'closed')
				assert.equal(holder.transport.state, 'closed')
				assert.equal(closes.length, 1)
				assert.equal(closes[0].unexpected, false)
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix1944: a refused ack that answers lawfully on retry ends cleanly', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		const closes = []
		client.events.on('close', (payload) => closes.push(payload))
		try {
			await client.connect()
			rig.closeScript = [{ ack: 0 }, { ack: undefined, effect: true }]
			rig.disposeScript = [{ ack: [] }, { ack: {}, effect: true }]
			await client.end()
			assert.equal(holder.transport.closeCalls, 2)
			assert.equal(holder.transport.disposeCalls, 2)
			assert.equal(client.session.state(), 'closed')
			assert.equal(closes.length, 1)
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1944: async refused close/dispose acks refuse end() the same way', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.closeScript = [{ ack: Promise.resolve(false) }, { ack: Promise.resolve('ERR') }]
			rig.disposeScript = [{ ack: Promise.resolve(0) }, { ack: Promise.resolve(null) }]
			await assert.rejects(client.end(), (err) => err?.code === 'session/transport-close-failed')
			assert.equal(holder.transport.closeCalls, 2)
			assert.equal(holder.transport.disposeCalls, 2)
			await client.end()
			assert.equal(client.session.state(), 'closed')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1944 control: void and object teardown acks end cleanly in one call each', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.closeScript = [{ ack: {}, effect: true }]
			rig.disposeScript = [{ ack: undefined, effect: true }]
			await client.end()
			assert.equal(holder.transport.closeCalls, 1)
			assert.equal(holder.transport.disposeCalls, 1)
			assert.equal(client.session.state(), 'closed')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1944 control: a throwing close or dispose still cannot block shutdown', async () => {
	for (const scripts of [
		{ closeScript: [{ throws: true }], disposeScript: [{ ack: undefined, effect: true }] },
		{ closeScript: [{ ack: undefined, effect: true }], disposeScript: [{ throws: true }] }
	]) {
		await withKeepalive(async () => {
			const rig = makeRig()
			const { client } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
			try {
				await client.connect()
				rig.closeScript = scripts.closeScript
				rig.disposeScript = scripts.disposeScript
				await client.end()
				assert.equal(client.session.state(), 'closed')
			} finally {
				await client.end().catch(() => {})
			}
		})
	}
})

test('fix1944: failed-attempt cleanup retries refused close/dispose acks once', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		rig.connectAck = 0
		rig.closeScript = [{ ack: false }, { ack: undefined, effect: true }]
		rig.disposeScript = [{ ack: null }, { ack: undefined, effect: true }]
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/connect-failed')
			assert.equal(holder.transport.closeCalls, 2, 'cleanup close retried')
			assert.equal(holder.transport.disposeCalls, 2, 'cleanup dispose retried')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1944: the transport-close path retries a refused dispose ack once', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.disposeScript = [{ ack: 0 }, { ack: undefined, effect: true }]
			holder.transport.drop()
			assert.equal(holder.transport.disposeCalls, 2, 'dispose retried on the close path')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix1944: the transport-close path retries an async refused dispose ack', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			rig.disposeScript = [{ ack: Promise.resolve('ERR') }, { ack: undefined, effect: true }]
			holder.transport.drop()
			await waitFor(() => holder.transport.disposeCalls >= 2, 'the async dispose retry')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
