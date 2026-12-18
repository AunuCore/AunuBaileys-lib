// fix328-fix1191-close-401-precedence.test.mjs — batch
// 3.0.28 G1 item 25 (HB-813 addendum 4): a chunk carrying
// a 401 (logged out, terminal) followed by a 515 (restart
// required) overwrote the pending server close with 515,
// so the dead session reconnected instead of landing in
// failed. Terminal close codes must win over any later
// non-terminal verdict in the same close, whichever order
// the stanzas arrive in.

import assert from 'node:assert/strict'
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
import { payloadIsLogin } from './helpers/login-payload.mjs'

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

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: 4_102_444_800, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: 4_102_444_800, key: serverIdentity.publicKey })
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
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] } : undefined)
	}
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
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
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
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] }))))
				}

				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	// Several stanzas in ONE chunk, the shape a single
	// transport read can carry.
	injectChunk(nodes) {
		const parts = nodes.map((node) => frameMessage(this.cipher.encrypt(encodeNode(node))))
		const total = parts.reduce((sum, part) => sum + part.length, 0)
		const chunk = new Uint8Array(total)
		let offset = 0
		for (const part of parts) {
			chunk.set(part, offset)
			offset += part.length
		}

		this.deliver(chunk)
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
		// Real transport close events are asynchronous.
		setImmediate(() => {
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		})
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

const FAILURE_401 = { tag: 'failure', attrs: { reason: '401' } }
const STREAM_515 = { tag: 'stream:error', attrs: { code: '515' }, content: [{ tag: 'restart-required', attrs: {} }] }
const RECONNECT_FAST = { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }

const runChunkCase = async (nodes) => {
	const rig = makeRig()
	const holder = { transport: undefined }
	const transports = []
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: RECONNECT_FAST,
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			transports.push(holder.transport)
			return holder.transport
		}
	})
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	try {
		await client.connect()
		await waitFor(() => client.session.state() === 'registered', 'registered')
		holder.transport.injectChunk(nodes)
		await waitFor(() => closes.length >= 1, 'close announced')
		await sleep(400)
		return { closes, state: client.session.state(), transports: transports.length }
	} finally {
		await client.end().catch(() => {})
	}
}

test('fix1191: 401 then 515 in one chunk stays terminal (closeCode 401, failed, no reconnect)', async () => {
	const { closes, state, transports } = await runChunkCase([FAILURE_401, STREAM_515])
	assert.equal(closes[0].code, 401)
	assert.equal(state, 'failed')
	assert.equal(transports, 1)
})

test('fix1191: 515 then 401 in one chunk is terminal too (order does not matter)', async () => {
	const { closes, state, transports } = await runChunkCase([STREAM_515, FAILURE_401])
	assert.equal(closes[0].code, 401)
	assert.equal(state, 'failed')
	assert.equal(transports, 1)
})

test('fix1191: control — a lone 515 still restarts and re-registers', async () => {
	const rig = makeRig()
	const holder = { transport: undefined }
	const transports = []
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: RECONNECT_FAST,
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			transports.push(holder.transport)
			return holder.transport
		}
	})
	try {
		await client.connect()
		await waitFor(() => client.session.state() === 'registered', 'registered')
		holder.transport.injectChunk([STREAM_515])
		await waitFor(() => transports.length >= 2 && client.session.state() === 'registered', 'reconnected after 515')
	} finally {
		await client.end().catch(() => {})
	}
})
