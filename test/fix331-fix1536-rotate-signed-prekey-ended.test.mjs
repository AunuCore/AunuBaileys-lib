// fix1536 — HB-982 addendum 131: rotateSignedPreKey
// after dispose() still minted keys through the signal
// provider, emitted upload events from the dead
// client, and only then failed (or silently uploaded
// nothing). The rotation now refuses client-closed
// before any provider call, and dispose() joins an
// in-flight rotation pass bounded.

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
	return { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), script: (node) => node }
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
const waitFor = async (condition, timeoutMs = 4000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) return true
		await sleep(5)
	}

	return condition()
}

test('rotateSignedPreKey after dispose refuses before any provider call', async () => {
	const notImplemented = (method) => async () => {
		throw new Error(`stub: ${method}`)
	}
	let bundleCalls = 0
	const stubSignal = {
		kind: 'stub',
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(9), privateKey: new Uint8Array(32) }),
		registrationId: async () => 4242,
		generatePreKeys: async (startId, count) =>
			Array.from({ length: count }, (_, offset) => ({
				keyId: startId + offset,
				keyPair: { publicKey: new Uint8Array(32).fill(6), privateKey: new Uint8Array(32).fill(8) }
			})),
		generateSignedPreKey: async (keyId) => ({
			keyId,
			keyPair: { publicKey: new Uint8Array(32).fill(7), privateKey: new Uint8Array(32).fill(9) },
			signature: new Uint8Array(64).fill(3)
		}),
		ownPreKeyBundle: async () => {
			bundleCalls += 1
			return {
				signedPreKey: { keyId: 1, keyPair: { publicKey: new Uint8Array(32).fill(7), privateKey: new Uint8Array(32).fill(9) }, signature: new Uint8Array(64).fill(3) },
				preKeys: [],
				signedPreKeyChanged: false
			}
		},
		processPeerBundle: async () => undefined,
		resetPeer: async () => undefined,
		peerSessionInfo: async () => undefined,
		encryptForPeer: notImplemented('encryptForPeer'),
		decryptFromPeer: notImplemented('decryptFromPeer'),
		createGroupSession: notImplemented('createGroupSession'),
		rotateGroupSession: notImplemented('rotateGroupSession'),
		processGroupDistribution: notImplemented('processGroupDistribution'),
		encryptForGroup: notImplemented('encryptForGroup'),
		decryptFromGroup: notImplemented('decryptFromGroup')
	}
	const rig = makeRig()
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		transportFactory: () => new FakeTransport(rig),
		initialCreds: registeredRaw(),
		signalProvider: stubSignal
	})
	const uploads = []
	client.events.on('prekeys.upload', (p) => uploads.push(p.status))
	await client.connect()
	assert.equal(await waitFor(() => client.state() === 'registered'), true)
	await client.rotateSignedPreKey()
	await client.dispose()
	const callsAtDispose = bundleCalls
	const uploadsAtDispose = uploads.length
	await assert.rejects(() => client.rotateSignedPreKey(), (err) => err?.code === 'session/client-closed')
	assert.equal(bundleCalls, callsAtDispose, 'no provider call after dispose')
	assert.equal(uploads.length, uploadsAtDispose, 'no upload event from the dead client')
})
