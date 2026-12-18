// fix328-fix1253-connect-open-emit-end-recheck.test.mjs
// HB-690 add.6: a host listener calling end() during the
// synchronous 'connection' open emit started teardown,
// but doConnect continued and connect() resolved success
// on a closing client.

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

test('fix1253: end() inside the open listener rejects connect() as client-closed', async () => {
	const rig = makeRig({ afterFinish: (t) => t.sendNode(SUCCESS) })
	const client = makeClient(rig, { initialCreds: registeredRaw() })
	let endPromise
	client.events.on('connection', (p) => {
		if (p.state === 'open' && !endPromise) endPromise = client.end()
	})
	await assert.rejects(client.connect(), (err) => err.code === 'session/client-closed')
	await endPromise
	await sleep(30)
	assert.equal(client.state(), 'closed')
	assert.equal(client.keepAliveTimer, undefined)
	assert.equal(rig.received.length, 0)
})

test('fix1253 control: end() after connect() resolves behaves as before', async () => {
	const rig = makeRig({ afterFinish: (t) => t.sendNode(SUCCESS) })
	const client = makeClient(rig, { initialCreds: registeredRaw() })
	await client.connect()
	await sleep(30)
	await client.end()
	assert.equal(client.state(), 'closed')
	assert.ok(rig.received.length > 0)
})
