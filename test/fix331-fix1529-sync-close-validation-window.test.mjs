// fix1529 — HB-982 addendum 129: a transport closing
// synchronously inside the validation-ok pairingState
// emit (the pre-open window, while connect() still
// awaits the transport open) left a registered zombie:
// connect() resolved over the dead socket, the close
// handler saw the opening flag and scheduled nothing,
// and queries parked until their timeouts. The open
// now re-asserts the transport after the await, and a
// registered judgement over a missing transport is a
// failed attempt, never a resolve.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	encodeCertificateDetails,
	FrameReassembler,
	frameMessage,
	generateX25519KeyPair,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const SUCCESS_STANZA = { tag: 'success', attrs: { t: '1700000000' }, content: [] }
const payloadIsLogin = (bytes) => {
	if (!(bytes instanceof Uint8Array)) return false
	let offset = 0
	const readVarint = () => {
		let value = 0
		let shift = 0
		while (offset < bytes.length && shift < 35) {
			const byte = bytes[offset]
			offset += 1
			value += (byte & 0x7f) * 2 ** shift
			if ((byte & 0x80) === 0) return value
			shift += 7
		}

		return undefined
	}
	while (offset < bytes.length) {
		const tag = readVarint()
		if (tag === undefined) return false
		const field = Math.floor(tag / 8)
		const wire = tag % 8
		if (field === 1 && wire === 0) return true
		if (wire === 0) {
			if (readVarint() === undefined) return false
		} else if (wire === 2) {
			const length = readVarint()
			if (length === undefined) return false
			offset += length
		} else return false
	}

	return false
}
const FAR_FUTURE = 4_102_444_800
const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}
const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), receivedPlain: [], script: (node) => node }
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
		if (this._state !== 'open') throw new Error(`fake transport cannot send while ${this._state}`)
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
			if (reply) this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
		}
	}
	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) handler(bytes)
		})
	}
	async close() {
		if (this._state === 'closed') return
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) handler({ code: 1000, reason: 'closed', unexpected: false })
	}
	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) handler({ code: 1006, reason: 'gone', unexpected: true })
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
const makeClient = (rig, extra = {}) => {
	const holder = { transport: undefined, transports: [] }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			holder.transports.push(holder.transport)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
}
const waitFor = async (condition, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) return true
		await sleep(5)
	}

	return condition()
}

test('control: clean open registers', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(await waitFor(() => client.state() === 'registered'), true)
	} finally {
		await client.dispose().catch(() => {})
	}
})

test('sync close inside the validation-ok emit refuses connect and reconnects', async () => {
	const rig = makeRig()
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw() })
	let dropped = false
	client.events.on('pairingState', (p) => {
		if (!dropped && p.to === 'registered') {
			dropped = true
			holder.transport.drop()
		}
	})
	try {
		await assert.rejects(() => client.connect(), (err) => err?.code === 'session/transport-closed')
		assert.notEqual(client.state(), 'registered')
		// The close handler's reconnect path runs: a second
		// transport is built and the session recovers.
		assert.equal(await waitFor(() => holder.transports.length >= 2 && client.state() === 'registered', 6000), true)
	} finally {
		await client.dispose().catch(() => {})
	}
})
