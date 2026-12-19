// fix1595-preopen-close-charge.test.mjs — batch 3.0.32 item 27
// HB-898 addendum 5: a synchronous transport close inside the
// handshake-done emit escaped the attempt charge (the wasOpen
// gate skipped transport-lost and the catch gate named only
// connecting/handshake/registered), so a peer dropping every
// pre-open session looped forever without reaching failed.
// The open-emit facet resolved connect() over a session the
// close had already moved to recovering.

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
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const unregisteredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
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
	return { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), transports: [] }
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
		rig.transports.push(this)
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
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}

				continue
			}

			decodeNode(this.cipher.decrypt(frame))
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

const makeStore = () => {
	const store = {
		saved: undefined,
		load: async () => store.saved,
		save: async (creds) => {
			store.saved = creds
		},
		clear: async () => {
			store.saved = undefined
		}
	}
	return store
}

const makeClient = (rig, store) =>
	createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: store,
		transportFactory: () => new FakeTransport(rig),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		initialCreds: unregisteredRaw(),
		reconnect: { backoff: { baseMs: 10, factor: 1, maxMs: 10 } }
	})

test('HB-898 add. 5: a synchronous close in the handshake-done emit charges the attempt', async () => {
	const rig = makeRig()
	const client = makeClient(rig, makeStore())
	const events = []
	let dropped = false
	client.events.on('pairingState', (payload) => {
		events.push(payload)
		if (!dropped && payload.event === 'handshake-done') {
			dropped = true
			rig.transports.at(-1).drop()
		}
	})
	try {
		await assert.rejects(() => client.connect(), (err) => err.code === 'session/transport-closed')
		const charge = events.find((payload) => payload.event === 'attempt-failed' && payload.from === 'awaiting-scan')
		assert.ok(charge, `the pre-open drop takes the attempt-failed charge (events: ${events.map((e) => `${e.from}-${e.event}->${e.to}`).join(', ')})`)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-898 add. 5: a synchronous close in the open emit refuses the connect verdict', async () => {
	const rig = makeRig()
	const client = makeClient(rig, makeStore())
	let dropped = false
	client.events.on('connection', (payload) => {
		if (!dropped && payload.state === 'open') {
			dropped = true
			rig.transports.at(-1).drop()
		}
	})
	try {
		await assert.rejects(() => client.connect(), (err) => err.code === 'session/transport-closed')
		assert.notEqual(client.session.state(), 'awaiting-scan')
		await sleep(30)
	} finally {
		await client.end().catch(() => {})
	}
})
