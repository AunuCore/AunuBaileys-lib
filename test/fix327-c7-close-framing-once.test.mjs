// fix327-c7-close-framing-once.test.mjs — batch 3.0.27
// cluster C7 item 99 (HB-813 addendum 3).
//
// The decrypt-failure close path already carried a
// once-guard (HB-813 addendum 2: only the first failure
// close is issued), but the framing-failure catch and the
// partial-frame-timeout callback re-armed close() per
// garbage chunk: five garbage chunks issued five closes
// (five listeners + force-timers on a real transport),
// and a partial-frame timeout followed by one more chunk
// closed twice. Both paths now take the same once-guard,
// and the timeout callback disarms the transport's stall
// signal so its timer cannot tear the socket down a
// second time.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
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

const waitFor = async (predicate, label, timeoutMs = 10000) => {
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
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		this.closeCalls = 0
		this.partialSignals = []
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error('fake transport not open')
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

	notePartialFramePending(pending) {
		this.partialSignals.push(pending)
	}

	async close() {
		this.closeCalls += 1
		// The close stays in flight: no close event is
		// delivered during the test, mirroring a real
		// transport whose close handshake is still running
		// while further chunks arrive.
		this._state = 'closing'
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

const makeClient = (extra = {}) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity), receivedPlain: [] }
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: false },
		...extra
	})
	return { client, holder }
}

// A header declaring 0xffffff bytes: past the frame cap,
// a fatal framing failure on every push.
const GARBAGE = Buffer.from([0xff, 0xff, 0xff])

test('HB-813 add.3: five garbage chunks issue exactly one framing close', async () => {
	const { client, holder } = makeClient()
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		for (let i = 0; i < 5; i += 1) {
			holder.transport.deliver(GARBAGE)
		}
		await sleep(50)
		assert.equal(holder.transport.closeCalls, 1, 'only the first framing failure may issue a close')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-813 add.3: a partial-frame timeout closes once and disarms the transport signal', async () => {
	const { client, holder } = makeClient({ partialFrameTimeoutMs: 120 })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// An unfinished 100-byte frame: the reassembler
		// deadline expires and closes the transport.
		holder.transport.deliver(Buffer.from([0, 0, 100, 1, 2, 3]))
		await waitFor(() => holder.transport.closeCalls === 1, 'the partial-frame timeout closes')
		// A garbage chunk arriving while that close is in
		// flight must not issue a second close.
		holder.transport.deliver(GARBAGE)
		await sleep(50)
		assert.equal(holder.transport.closeCalls, 1, 'the timeout close is the only close')
		assert.equal(
			holder.transport.partialSignals.at(-1),
			false,
			'the timeout disarms the transport stall signal so its timer cannot tear down again'
		)
	} finally {
		await client.end().catch(() => {})
	}
})
