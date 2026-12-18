// fix329-fix1334 — HB-1035 addendum 58: the ack
// overflow deadline was a wall-clock instant, so a
// wall correction forward acked overflow stanzas
// instantly (before their handlers could settle)
// and one backward postponed the ack past its
// bound. The overflow deadline now measures
// monotonic time from arrival.

import assert from 'node:assert/strict'
import test from 'node:test'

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PEER = '628222@s.whatsapp.net'
const FAR_FUTURE = 4102444800

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}
const SUCCESS_STANZA = { tag: 'success', attrs: { t: '1700000000' }, content: [] }
const payloadIsLogin = (payload) => payload !== undefined && payload.length > 0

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
	async connect() { this._state = 'open'; this.rig.connectCount += 1 }
	send(data) {
		if (this._state !== 'open') throw new Error('fake transport closed')
		let chunk = data
		if (!this.introChecked) { this.introChecked = true; chunk = chunk.subarray(STREAM_HEADER.length) }
		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) { this.helloDone = true; this.deliver(frameMessage(this.responder.acceptClientHello(frame))); continue }
				const finish = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish.clientPayload)) this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				continue
			}
			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
		}
	}
	async sendTracked(data) { this.send(data) }
	sendNode(node) { this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node)))) }
	deliver(bytes) { queueMicrotask(() => { for (const h of [...this.dataHandlers]) h(bytes) }) }
	async close() { this._state = 'closed'; for (const h of [...this.closeHandlers]) h({ code: 1000, reason: 'closed', unexpected: false }) }
	dispose() { this._state = 'closed'; this.dataHandlers.clear(); this.closeHandlers.clear(); this.errorHandlers.clear() }
	onData(h) { this.dataHandlers.add(h); return () => this.dataHandlers.delete(h) }
	onClose(h) { this.closeHandlers.add(h); return () => this.closeHandlers.delete(h) }
	onError(h) { this.errorHandlers.add(h); return () => this.errorHandlers.delete(h) }
}

const makeClientRig = async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), connectCount: 0, receivedPlain: [] }
	const holder = { transport: undefined }
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		transportFactory: () => { holder.transport = new FakeTransport(rig); return holder.transport },
		reconnect: { enabled: false },
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '628123456789@s.whatsapp.net', name: 'Rig User' }
		}
	})
	await client.connect()
	return { rig, client, holder }
}

const ackFor = (rig, id) => rig.receivedPlain.find((n) => n.tag === 'ack' && n.attrs?.id === id)
const realDateNow = Date.now.bind(Date)

const runCase = async (jumpMs) => {
	const { rig, client, holder } = await makeClientRig()
	try {
		client.onNode('message', () => new Promise(() => {}))
		for (let i = 0; i < 1000; i++) {
			holder.transport.sendNode({ tag: 'message', attrs: { id: `FILL${i}`, from: PEER, type: 'chat' }, content: [] })
		}
		await sleep(300)
		const startedAt = realDateNow()
		holder.transport.sendNode({ tag: 'message', attrs: { id: 'K2OVF', from: PEER, type: 'chat' }, content: [] })
		await sleep(100)
		if (jumpMs !== 0) {
			const base = realDateNow()
			Date.now = () => base + jumpMs + (realDateNow() - base)
			holder.transport.sendNode({ tag: 'message', attrs: { id: 'K2TRG', from: PEER, type: 'chat' }, content: [] })
		}
		let ackedAt = -1
		for (let waited = 0; waited < 8000; waited += 100) {
			await sleep(100)
			if (ackFor(rig, 'K2OVF')) { ackedAt = realDateNow() - startedAt; break }
		}
		return ackedAt
	} finally {
		Date.now = realDateNow
		await client.end().catch(() => {})
	}
}

test('HB-1035 add. 58: a wall jump forward does not ack the overflow stanza early', async () => {
	const ackedAt = await runCase(120000)
	assert.ok(ackedAt >= 4000 && ackedAt <= 6500, `the overflow ack landed on its monotonic bound (at ${ackedAt} ms)`)
})

test('HB-1035 add. 58: a wall jump backward does not postpone the overflow ack', async () => {
	const ackedAt = await runCase(-120000)
	assert.ok(ackedAt >= 4000 && ackedAt <= 6500, `the overflow ack landed on its monotonic bound (at ${ackedAt} ms)`)
})

test('HB-1035 add. 58: without a jump the overflow ack lands on the same bound', async () => {
	const ackedAt = await runCase(0)
	assert.ok(ackedAt >= 4000 && ackedAt <= 6500, `the overflow ack landed on its bound (at ${ackedAt} ms)`)
})
