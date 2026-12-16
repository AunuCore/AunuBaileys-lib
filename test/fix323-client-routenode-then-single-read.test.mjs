// fix323-client-routenode-then-single-read.test.mjs — HB-676 addendum 101.
//
// routeNode (and syncPartialFrameSignal) pre-read a handler result's
// `then` before handing it to the adoption helper, defeating the
// helper's single-read discipline: a flipping getter answered the
// pre-read with a function and the helper's own read with a
// non-function, so the handler's then() was never called and the
// stanza was acked unprocessed. Both sites now call the helper
// directly — its single read is the only read.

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
import { startFakeServer } from './helpers/fake-server.mjs'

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

/** A thenable whose `then` getter flips: function on the first read, gone afterwards. */
const flippingThenable = (settle) => {
	const probe = { reads: 0, calls: 0 }
	const thenable = {}
	Object.defineProperty(thenable, 'then', {
		get() {
			probe.reads += 1
			if (probe.reads > 1) {
				return undefined
			}

			return (onFulfilled, onRejected) => {
				probe.calls += 1
				settle(onFulfilled, onRejected)
			}
		}
	})
	return { thenable, probe }
}

// ---- registered-session rig (fake server) -----------------------------------

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}

	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}

	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}

	return replyIq(node)
}

const startRegistered = async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	return { rig, client }
}


const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

const ackFor = (rig, id) => rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === id)

test('HB-676 add. 101: routeNode adopts a flipping-then handler result through one read', async () => {
	const { rig, client } = await startRegistered()
	try {
		const { thenable, probe } = flippingThenable((onFulfilled) => onFulfilled(undefined))
		client.session.onNode('message', () => thenable)
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'M-FLIP', from: '6212345@s.whatsapp.net', type: 'chat' },
			content: []
		})
		await waitFor(() => ackFor(rig, 'M-FLIP'), 'the fulfilled handler draws its ack')
		assert.equal(probe.calls, 1, 'the handler then() was called exactly once')
		assert.equal(probe.reads, 1, 'then was read exactly once — no pre-read consumed the function answer')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-676 add. 101: a flipping-then handler rejection declines the ack', async () => {
	const { rig, client } = await startRegistered()
	try {
		const errors = []
		client.events.on('stanza-handler-error', (payload) => errors.push(payload))
		const { thenable, probe } = flippingThenable((_onFulfilled, onRejected) => onRejected(new Error('flip boom')))
		client.session.onNode('message', () => thenable)
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'M-FLIP-REJECT', from: '6212345@s.whatsapp.net', type: 'chat' },
			content: []
		})
		await waitFor(() => errors.length >= 1, 'the rejection surfaces')
		await sleep(200)
		assert.equal(probe.calls, 1)
		assert.equal(probe.reads, 1)
		assert.equal(ackFor(rig, 'M-FLIP-REJECT'), false, 'the rejected commit is not acked')
		assert.deepEqual(errors[0], { tag: 'message', code: 'session/handler-failed' })
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- pairing rig for the syncPartialFrameSignal facet ------------------------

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

class HookTransport {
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
		this.hookProbes = []
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	notePartialFramePending() {
		const { thenable, probe } = flippingThenable((onFulfilled) => onFulfilled(undefined))
		this.hookProbes.push(probe)
		return thenable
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

			decodeNode(this.cipher.decrypt(frame))
		}
	}

	sendNode(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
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

test('HB-676 add. 101: syncPartialFrameSignal settles the hook result through one read', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity) }
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new HookTransport(rig)
			return holder.transport
		},
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		const transport = holder.transport
		transport.hookProbes.length = 0
		transport.sendNode({ tag: 'presence', attrs: { from: '6212345@s.whatsapp.net' } })
		await waitFor(() => transport.hookProbes.length >= 1, 'the partial-frame hook runs')
		await sleep(50)
		for (const probe of transport.hookProbes) {
			assert.equal(probe.calls, 1, 'every hook then() was called')
			assert.equal(probe.reads, 1, 'every hook then was read exactly once')
		}
	} finally {
		await client.end().catch(() => {})
	}
})
