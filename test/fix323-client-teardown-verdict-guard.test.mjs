// fix323-client-teardown-verdict-guard.test.mjs — HB-1004 addendum 228.
//
// The teardown paths read their close/dispose/off verdicts with a
// bare typeof outside every try: a throwing getter aborted end()
// raw (no close event, machine left pre-teardown) and aborted the
// transport-close path the same way (frame waiter, close event,
// pending settlement and reconnect scheduling all skipped). Each
// verdict read now sits inside a guard — an unreadable slot counts
// as absent, the reading is taken once, and teardown always
// completes (invariant A).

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

class HostileTransport {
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
		this.disposeCalls = 0
		this.armDisposeThrow = false
		this.armCloseThrow = false
		this.armOffThrow = false
		this.failConnect = false
	}

	get state() {
		return this._state
	}

	get dispose() {
		if (this.armDisposeThrow) {
			throw new TypeError('dispose getter boom')
		}

		return () => {
			this.disposeCalls += 1
			this._state = 'closed'
			this.dataHandlers.clear()
			this.closeHandlers.clear()
			this.errorHandlers.clear()
		}
	}

	get close() {
		if (this.armCloseThrow) {
			throw new TypeError('close getter boom')
		}

		return async () => {
			if (this._state === 'closed') {
				return
			}

			this._state = 'closed'
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		}
	}

	async connect() {
		if (this.failConnect) {
			// The verdict slots turn hostile only once the attempt
			// is under way, so the factory shape check still passes
			// and the cleanup path is the one under test.
			this.armCloseThrow = true
			this.armDisposeThrow = true
			throw new Error('connect boom')
		}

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

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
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

	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1006, reason: 'gone', unexpected: true })
		}
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => {
			if (this.armOffThrow) {
				throw new Error('off boom')
			}

			this.closeHandlers.delete(handler)
		}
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

const makeClient = (transportOptions = {}) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity) }
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new HostileTransport(rig)
			Object.assign(holder.transport, transportOptions)
			return holder.transport
		},
		initialCreds: registeredRaw(),
		reconnect: { enabled: false }
	})
	return { client, holder }
}

test('HB-1004 add. 228: end() completes past a throwing dispose getter and a throwing unsubscribe', async () => {
	const { client, holder } = makeClient()
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const closeSeen = []
		client.events.on('close', (payload) => closeSeen.push(payload))
		holder.transport.armDisposeThrow = true
		holder.transport.armOffThrow = true
		await client.end()
		assert.equal(client.session.state(), 'closed', 'teardown reaches the closed transition')
		assert.deepEqual(closeSeen, [{ unexpected: false }], 'the clean close event fires exactly once')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1004 add. 228: the transport-close path completes past a throwing dispose getter', async () => {
	const { client, holder } = makeClient()
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const closeSeen = []
		client.events.on('close', (payload) => closeSeen.push(payload))
		const pending = client.session
			.query({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] }, 60_000)
			.then(
				() => null,
				(err) => err
			)
		holder.transport.armDisposeThrow = true
		holder.transport.drop()
		await waitFor(() => closeSeen.length >= 1, 'the close event fires')
		assert.equal(closeSeen[0].unexpected, true)
		const failure = await pending
		assert.equal(failure?.code, 'session/transport-closed', 'pending queries settle on the close path')
		assert.notEqual(client.session.state(), 'registered', 'the machine leaves registered')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1004 add. 228: failed-attempt cleanup completes past throwing close/dispose getters', async () => {
	const { client } = makeClient({ failConnect: true })
	try {
		await assert.rejects(
			client.connect(),
			(err) => err && typeof err.code === 'string' && err.code.startsWith('session/') && !(err instanceof TypeError),
			'the attempt fails structured, never with the raw getter throw from its own cleanup'
		)
		assert.notEqual(client.session.state(), 'connecting', 'the machine is not wedged mid-attempt')
	} finally {
		await client.end().catch(() => {})
	}
})
