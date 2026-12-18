// fix1249 (HB-561 add. 3): the receipt-handoff failure mark keyed on
// the bare message id, so another chat's successful receipt with the
// same id cleared the mark and the stanza ack sealed the lost receipt.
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
const FAR_FUTURE = 4102444800
const CHAT_A = '628111@s.whatsapp.net'
const CHAT_B = '628222@s.whatsapp.net'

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
const acksFor = (rig, id, to) => rig.receivedPlain.filter((n) => n.tag === 'ack' && n.attrs?.id === id && (to === undefined || n.attrs?.to === to))
const waitFor = async (cond, label) => {
	const deadline = Date.now() + 5000
	while (Date.now() < deadline) { if (cond()) return; await sleep(5) }
	throw new Error(`timeout ${label}`)
}

test('fix1249 another chat success with the same id does not clear the failure mark', async () => {
	const keepalive = setInterval(() => {}, 1000)
	const { rig, client, holder } = await makeClientRig()
	try {
		let releaseA
		const gateA = new Promise((r) => { releaseA = r })
		let aAttempted = false
		client.session.onNode('message', async (node) => {
			if (node.attrs.from === CHAT_A) {
				try {
					client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'delivery' }, content: 42 })
				} catch {}
				aAttempted = true
				await gateA
			} else {
				client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'delivery' } })
			}
		})
		holder.transport.sendNode({ tag: 'message', attrs: { id: 'SHARED-1', from: CHAT_A, type: 'chat' }, content: [] })
		await waitFor(() => aAttempted, 'A receipt attempted')
		holder.transport.sendNode({ tag: 'message', attrs: { id: 'SHARED-1', from: CHAT_B, type: 'chat' }, content: [] })
		await waitFor(() => acksFor(rig, 'SHARED-1', CHAT_B).length >= 1, 'B ack')
		releaseA()
		await sleep(400)
		assert.equal(acksFor(rig, 'SHARED-1', CHAT_A).length, 0)
		assert.equal(acksFor(rig, 'SHARED-1', CHAT_B).length, 1)
	} finally {
		await client.end().catch(() => {})
		clearInterval(keepalive)
	}
})

test('fix1249 control: a lone failed receipt still declines its ack', async () => {
	const keepalive = setInterval(() => {}, 1000)
	const { rig, client, holder } = await makeClientRig()
	try {
		client.session.onNode('message', async (node) => {
			try {
				client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'delivery' }, content: 42 })
			} catch {}
		})
		holder.transport.sendNode({ tag: 'message', attrs: { id: 'SOLO-1', from: CHAT_A, type: 'chat' }, content: [] })
		await sleep(400)
		assert.equal(acksFor(rig, 'SOLO-1', CHAT_A).length, 0)
	} finally {
		await client.end().catch(() => {})
		clearInterval(keepalive)
	}
})

test('fix1249 control: a successful receipt lets its own ack through', async () => {
	const keepalive = setInterval(() => {}, 1000)
	const { rig, client, holder } = await makeClientRig()
	try {
		client.session.onNode('message', async (node) => {
			client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'delivery' } })
		})
		holder.transport.sendNode({ tag: 'message', attrs: { id: 'OK-1', from: CHAT_A, type: 'chat' }, content: [] })
		await waitFor(() => acksFor(rig, 'OK-1', CHAT_A).length >= 1, 'ack')
		assert.equal(acksFor(rig, 'OK-1', CHAT_A).length, 1)
	} finally {
		await client.end().catch(() => {})
		clearInterval(keepalive)
	}
})
