// fix327-c7-finish-pairing-failed.test.mjs — batch
// 3.0.27 cluster C7 item 100 (HB-750 addendum 5).
//
// A transport drop in the middle of finishPairing's
// completion save, with the reconnect attempt budget
// exhausting before the save landed, left the machine in
// `failed` even though the server-issued credentials were
// persisted and `me` stood filled: completePairing
// rejected client-closed and a retry refused
// pairing-not-awaiting — recovery existed only through a
// manual resetPairing(). The pairing itself succeeded,
// so the saved registration now supersedes the exhausted
// reconnect budget: the completion announces the creds,
// clears the spent window through the reset edge, and
// re-arms the reconnect so the session promotes through
// the ordinary handshake validation.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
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

const findDescendant = (node, tag) => {
	if (!node || typeof node !== 'object') {
		return undefined
	}

	if (node.tag === tag) {
		return node
	}

	if (Array.isArray(node.content)) {
		for (const child of node.content) {
			const found = findDescendant(child, tag)
			if (found) {
				return found
			}
		}
	}

	return undefined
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
		this.rig.connectCount += 1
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
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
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
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1006, reason: 'gone', unexpected: true })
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

/** A transport whose connect always fails: every reconnect attempt charges the pairing budget. */
class FailingTransport {
	constructor() {
		this._state = 'idle'
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'closed'
		throw new Error('connect refused')
	}

	send() {
		throw new Error('fake transport not open')
	}

	async sendTracked() {
		throw new Error('fake transport not open')
	}

	async close() {
		this._state = 'closed'
	}

	dispose() {
		this._state = 'closed'
	}

	onData() {
		return () => {}
	}

	onClose() {
		return () => {}
	}

	onError() {
		return () => {}
	}
}

/** A creds store whose saves can be held at a gate while the race plays out. */
class GateStore extends MemoryCredsStore {
	constructor() {
		super()
		this.gate = undefined
		this.gateEntered = false
	}

	armGate() {
		this.gateEntered = false
		this.gate = new Promise((resolve) => {
			this.releaseGate = resolve
		})
	}

	release() {
		const release = this.releaseGate
		this.gate = undefined
		this.releaseGate = undefined
		release?.()
	}

	async save(creds) {
		if (this.gate) {
			this.gateEntered = true
			await this.gate
		}

		await super.save(creds)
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

test('HB-750 add.5: a saved registration supersedes an exhausted reconnect budget', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = {
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		healthy: true,
		script: (node) => {
			const link = findDescendant(node, 'link_code_companion_reg')
			if (link?.attrs?.stage === 'companion_hello') {
				return {
					tag: 'iq',
					attrs: { ...node.attrs, type: 'result' },
					content: [
						{
							tag: 'link_code_companion_reg',
							attrs: {},
							content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-fix327', 'utf8') }]
						}
					]
				}
			}

			if (node.tag === 'iq' && node.attrs?.id) {
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
			}

			return undefined
		}
	}
	const store = new GateStore()
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		pairingMode: 'code',
		credsStore: store,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			if (!rig.healthy) {
				return new FailingTransport()
			}

			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const credsEvents = []
	client.events.on('creds', (payload) => credsEvents.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		await client.requestPairingCode('628123456789', 'ABCD1234')
		store.armGate()
		const completion = client.completePairing(registeredRaw()).then(
			() => null,
			(err) => err
		)
		await waitFor(() => store.gateEntered, 'the completion save is in flight')
		assert.equal(client.session.state(), 'validating')
		// Drop mid-save; every reconnect attempt fails until
		// the pairing attempt budget exhausts into `failed`.
		rig.healthy = false
		holder.transport.drop()
		await waitFor(() => client.session.state() === 'failed', 'the reconnect budget exhausts into failed')
		// The network heals and the held save lands: the
		// registration is persisted, so the completion must
		// stand and the session must recover on its own —
		// no manual resetPairing().
		rig.healthy = true
		store.release()
		const failure = await completion
		assert.equal(failure, null, `the completion resolves against its saved registration, got ${failure?.code ?? failure}`)
		await waitFor(() => client.session.state() === 'registered', 'the session promotes through the re-armed reconnect')
		assert.equal(client.session.creds()?.me?.id, '6212345@s.whatsapp.net')
		assert.ok(credsEvents.length >= 1, 'the creds event fires for the completed pairing')
		const stored = await store.load()
		assert.equal(stored?.me?.id, '6212345@s.whatsapp.net', 'the registration stands persisted')
	} finally {
		store.release()
		await client.end().catch(() => {})
	}
})
