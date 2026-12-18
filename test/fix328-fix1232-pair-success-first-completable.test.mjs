// fix1232 (HB-609 add. 124): a malformed first pair-success shadowed a
// completable second one and closed the attempt 408. The first
// completable pair-success wins.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler, NoiseResponder, STREAM_HEADER,
	encodeCertificateDetails, frameMessage, generateX25519KeyPair, xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const payloadIsLogin = (bytes) => {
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
		if (wire === 0) { if (readVarint() === undefined) return false }
		else if (wire === 2) { const len = readVarint(); if (len === undefined) return false; offset += len }
		else return false
	}
	return false
}
const SUCCESS_STANZA = { tag: 'success', attrs: { t: '1700000000' }, content: [] }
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
	return {
		rootPair, serverIdentity, certChain: buildChain(rootPair, serverIdentity), transports: [],
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) return undefined
			return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
		}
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
		rig.transports.push(this)
	}
	get state() { return this._state }
	async connect() { this._state = 'open' }
	send(data) {
		if (this._state !== 'open') throw new Error('fake transport cannot send')
		let chunk = data
		if (!this.introChecked) { this.introChecked = true; chunk = chunk.subarray(STREAM_HEADER.length) }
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
	deliver(bytes) { queueMicrotask(() => { for (const handler of [...this.dataHandlers]) handler(bytes) }) }
	sendNode(node) { this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node)))) }
	async close() {
		if (this._state === 'closed') return
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) handler({ code: 1000, reason: 'closed', unexpected: false })
	}
	dispose() { this._state = 'closed'; this.dataHandlers.clear(); this.closeHandlers.clear(); this.errorHandlers.clear() }
	onData(handler) { this.dataHandlers.add(handler); return () => this.dataHandlers.delete(handler) }
	onClose(handler) { this.closeHandlers.add(handler); return () => this.closeHandlers.delete(handler) }
	onError(handler) { this.errorHandlers.add(handler); return () => this.errorHandlers.delete(handler) }
}
const refNode = (ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })
const pairDevice = (refs) => ({ tag: 'pair-device', attrs: {}, content: refs.map(refNode) })
const iqMd = (id, children) => ({ tag: 'iq', attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' }, content: children })

const runCase = async (stanza, waitMs) => {
	const keepalive = setInterval(() => {}, 1000)
	const rig = makeRig()
	const store = { saved: undefined, load: async () => store.saved, save: async (creds) => { store.saved = creds }, clear: async () => { store.saved = undefined } }
	const client = createClient({
		url: 'ws://rig.invalid', certRootPublicKey: rig.rootPair.publicKey, certRootSerial: 0,
		credsStore: store, transportFactory: () => new FakeTransport(rig),
		fetchLatestVersion: async () => [2, 3000, 1056665813], initialCreds: unregisteredRaw(),
		qrTimeoutMs: 60, reconnect: { enabled: false }
	})
	const refs = []
	const closes = []
	client.events.on('qr', (payload) => refs.push(payload.value.split('#')[1].split(',')[0]))
	client.events.on('close', (payload) => closes.push(`${payload.code ?? '-'}:${payload.reason ?? '-'}`))
	try {
		await client.connect()
		rig.transports.at(-1).sendNode(stanza)
		await sleep(waitMs)
		return { refs: [...refs], closes: [...closes], transportState: rig.transports.at(-1).state }
	} finally {
		await client.end().catch(() => {})
		clearInterval(keepalive)
	}
}


const pairSuccessCompletable = () => ({
	tag: 'pair-success', attrs: {},
	content: [{ tag: 'device-identity', attrs: {}, content: Buffer.from([1, 2, 3, 4]) }]
})
const pairSuccessMalformed = () => ({ tag: 'pair-success', attrs: {}, content: [] })

test('fix1232: a malformed first pair-success does not shadow a completable second', async () => {
	const result = await runCase(iqMd('ps-t2', [pairSuccessMalformed(), pairSuccessCompletable()]), 500)
	assert.deepEqual(result.closes, [])
	assert.equal(result.transportState, 'open')
})

test('fix1232 control: a single completable pair-success does not close', async () => {
	const result = await runCase(iqMd('ps-c2', [pairSuccessCompletable()]), 500)
	assert.deepEqual(result.closes, [])
	assert.equal(result.transportState, 'open')
})

test('fix1232 control: a lone malformed pair-success still closes observably', async () => {
	const result = await runCase(iqMd('ps-c3', [pairSuccessMalformed()]), 500)
	assert.deepEqual(result.closes, ['408:pair-success-malformed'])
})
