// fix328-fix1255-pairdevice-id-length-cap.test.mjs
// HB-982 add.165: a pair-device iq id had no length or
// character cap — a 100.000-char id parked pre-open and
// echoed verbatim onto the wire at open.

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const FAR_FUTURE = 4_102_444_800
const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}
const SUCCESS = { tag: 'success', attrs: { lid: '123456789@lid', t: '1766000000' } }

const makeRig = (opts = {}) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), received: [], afterFinish: opts.afterFinish ?? (() => {}) }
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
	get state() { return this._state }
	async connect() { this._state = 'open' }
	send(data) {
		if (this._state !== 'open') throw new Error('fake transport not open')
		let chunk = data
		if (!this.introChecked) { this.introChecked = true; chunk = chunk.subarray(STREAM_HEADER.length) }
		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) { this.helloDone = true; this.deliver(frameMessage(this.responder.acceptClientHello(frame))); continue }
				this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				this.rig.afterFinish(this)
				continue
			}
			this.rig.received.push(decodeNode(this.cipher.decrypt(frame)))
		}
	}
	deliver(bytes) { queueMicrotask(() => { for (const h of [...this.dataHandlers]) h(bytes) }) }
	sendNode(node) { this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node)))) }
	async close() {
		if (this._state === 'closed') return
		this._state = 'closed'
		for (const h of [...this.closeHandlers]) h({ code: 1000, reason: 'closed', unexpected: false })
	}
	dispose() { this._state = 'closed'; this.dataHandlers.clear(); this.closeHandlers.clear(); this.errorHandlers.clear() }
	onData(h) { this.dataHandlers.add(h); return () => this.dataHandlers.delete(h) }
	onClose(h) { this.closeHandlers.add(h); return () => this.closeHandlers.delete(h) }
	onError(h) { this.errorHandlers.add(h); return () => this.errorHandlers.delete(h) }
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig' }
	}
}

const makeClient = (rig, extra = {}) => createClient({
	url: 'ws://rig.invalid',
	certRootPublicKey: rig.rootPair.publicKey,
	certRootSerial: 0,
	payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
	transportFactory: () => new FakeTransport(rig),
	...extra
})

const pairDeviceIq = (id) => ({
	tag: 'iq',
	attrs: { type: 'set', xmlns: 'md', id },
	content: [{ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('refToken123') }] }]
})

test('fix1255: an overlong pair-device iq id is not echoed, refs still process', async () => {
	const rig = makeRig({ afterFinish: (t) => t.sendNode(pairDeviceIq('x'.repeat(100_000))) })
	const client = makeClient(rig)
	let qrSeen = 0
	client.events.on('qr', () => { qrSeen += 1 })
	await client.connect()
	await sleep(30)
	const result = rig.received.find((n) => n.tag === 'iq' && n.attrs?.type === 'result')
	assert.equal(result, undefined)
	assert.equal(qrSeen, 1)
	await client.end()
})

test('fix1255: a whitespace-bearing pair-device iq id is not echoed', async () => {
	const rig = makeRig({ afterFinish: (t) => t.sendNode(pairDeviceIq('bad id')) })
	const client = makeClient(rig)
	await client.connect()
	await sleep(30)
	const result = rig.received.find((n) => n.tag === 'iq' && n.attrs?.type === 'result')
	assert.equal(result, undefined)
	await client.end()
})

test('fix1255 control: a normal pair-device iq id is answered as before', async () => {
	const rig = makeRig({ afterFinish: (t) => t.sendNode(pairDeviceIq('pd-1')) })
	const client = makeClient(rig)
	let qrSeen = 0
	client.events.on('qr', () => { qrSeen += 1 })
	await client.connect()
	await sleep(30)
	const result = rig.received.find((n) => n.tag === 'iq' && n.attrs?.type === 'result')
	assert.equal(result?.attrs?.id, 'pd-1')
	assert.equal(qrSeen, 1)
	await client.end()
})
