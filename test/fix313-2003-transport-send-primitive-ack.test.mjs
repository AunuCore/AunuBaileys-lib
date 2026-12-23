// fix2003 (HB-676 addendum 214): the client send sites
// judged only false/null, so a transport answering a
// primitive or array ack without writing a frame noted a
// successful handoff over a spent Noise nonce with no
// poison — sendNode, the tracked fallback, sendTracked and
// the handshake flight alike. A primitive/array ack now
// takes the throw path (session/send-failed + poison;
// handshake: session/handshake-send-failed); void and
// object acks stay lawful. Fully offline.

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

		const slot = !this.introChecked ? 'handshakeScript' : this.cipher ? 'nextSendScript' : undefined
		const scripted = slot ? this.rig[slot] : undefined
		if (scripted) {
			this.rig[slot] = undefined
			if (scripted.effect) {
				this.processSend(data)
			}

			return scripted.ack
		}

		this.processSend(data)
		return Promise.resolve()
	}

	processSend(data) {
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

const probeNode = () => ({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', id: 'probe-1' }, content: [] })

for (const [label, ack] of ACK_CASES) {
	test(`fix2003: a sync ${label} transport ack throws send-failed and poisons`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			const { client } = makeClient(rig, { initialCreds: registeredRaw() })
			try {
				await client.connect()
				assert.equal(client.session.state(), 'registered')
				rig.nextSendScript = { ack }
				assert.throws(() => client.session.sendNode(probeNode()), (err) => err?.code === 'session/send-failed')
				await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

for (const [label, ack] of [['zero', 0], ['err-string', 'ERR'], ['array', []], ['null', null]]) {
	test(`fix2003: an async ${label} transport ack poisons instead of reporting success`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			const { client } = makeClient(rig, { initialCreds: registeredRaw() })
			try {
				await client.connect()
				rig.nextSendScript = { ack: Promise.resolve(ack) }
				client.session.sendNode(probeNode())
				await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

for (const [label, ack] of [['zero', 0], ['array', []], ['err-string', 'ERR']]) {
	test(`fix2003: a tracked fallback send over a sync ${label} ack rejects send-failed`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			const { client } = makeClient(rig, { initialCreds: registeredRaw() })
			try {
				await client.connect()
				rig.nextSendScript = { ack }
				await assert.rejects(client.session.sendNodeTracked(probeNode()), (err) => err?.code === 'session/send-failed')
				await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix2003: a tracked fallback send over an async zero ack rejects send-failed', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			rig.nextSendScript = { ack: Promise.resolve(0) }
			await assert.rejects(client.session.sendNodeTracked(probeNode()), (err) => err?.code === 'session/send-failed')
			await waitFor(() => rig.connectCount >= 2, 'the poison re-handshake')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

for (const [label, ack] of ACK_CASES) {
	test(`fix2003: sendTracked resolving ${label} rejects send-failed and poisons`, async () => {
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

for (const [label, ack] of [['zero', 0], ['err-string', 'ERR'], ['array', []], ['false', false]]) {
	test(`fix2003: a sync ${label} ack on the handshake flight fails the attempt at once`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			rig.handshakeScript = { ack }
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
}

test('fix2003: an async zero ack on the handshake flight fails the attempt', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		rig.handshakeScript = { ack: Promise.resolve(0) }
		const { client } = makeClient(rig, { initialCreds: registeredRaw(), connectTimeoutMs: 3000, reconnect: { enabled: false } })
		try {
			await assert.rejects(client.connect(), (err) => err?.code === 'session/handshake-send-failed')
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2003 control: void acks send and stay healthy', async () => {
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

test('fix2003 control: an object ack that took the frame stays healthy', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			rig.nextSendScript = { ack: {}, effect: true }
			client.session.sendNode(probeNode())
			await sleep(150)
			assert.equal(rig.connectCount, 1, 'no poison, no reconnect')
			assert.ok(rig.receivedPlain.some((node) => node.attrs?.id === 'probe-1'))
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2003 control: sendTracked resolving an object ack resolves', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		rig.useTracked = true
		rig.trackedAck = {}
		const { client } = makeClient(rig, { initialCreds: registeredRaw() })
		try {
			await client.connect()
			await client.session.sendNodeTracked(probeNode())
			await sleep(100)
			assert.equal(rig.connectCount, 1)
		} finally {
			await client.end().catch(() => {})
		}
	})
})

test('fix2003 control: an object ack on the handshake flight still registers', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		rig.handshakeScript = { ack: {}, effect: true }
		const { client } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
		try {
			await client.connect()
			assert.equal(client.session.state(), 'registered')
		} finally {
			await client.end().catch(() => {})
		}
	})
})
