// fix1288 (HB-561 addendum 4): the receipt-handoff
// mark was keyed on the receipt's participant spelling
// while the ack decision keyed on the stanza's raw
// participant — a group recovery receipt names the
// canonical participant, the stanza arrived under the
// raw (LID) form, so the failed handoff's mark was
// invisible and the ack sealed the lost receipt. The
// ack decision now consumes the mark under every
// linked participant form (the stanza's
// participant_alt and the identity map's LID/PN links,
// which the receive pipeline installs from that same
// stanza before the ack decision runs).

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

const GROUP = '120363000000000000@g.us'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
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
	get state() {
		return this._state
	}
	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
	}
	send(data) {
		if (this._state !== 'open') throw new Error('fake transport closed')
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
				if (payloadIsLogin(finish.clientPayload)) this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				continue
			}
			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
		}
	}
	async sendTracked(data) {
		this.send(data)
	}
	sendNode(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
	}
	deliver(bytes) {
		queueMicrotask(() => {
			for (const h of [...this.dataHandlers]) h(bytes)
		})
	}
	async close() {
		this._state = 'closed'
		for (const h of [...this.closeHandlers]) h({ code: 1000, reason: 'closed', unexpected: false })
	}
	dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}
	onData(h) {
		this.dataHandlers.add(h)
		return () => this.dataHandlers.delete(h)
	}
	onClose(h) {
		this.closeHandlers.add(h)
		return () => this.closeHandlers.delete(h)
	}
	onError(h) {
		this.errorHandlers.add(h)
		return () => this.errorHandlers.delete(h)
	}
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
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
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
const acksFor = (rig, id) => rig.receivedPlain.filter((n) => n.tag === 'ack' && n.attrs?.id === id)

// A receipt whose content is not encodable fails its handoff at encode time.
const failingReceipt = (client, participant) => {
	client.session.onNode('message', async (node) => {
		try {
			client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'retry', participant }, content: 42 })
		} catch {}
	})
}

test('fix1288: a canonical-participant handoff failure declines the ack of the raw-participant stanza (participant_alt bridge)', async () => {
	const { rig, client, holder } = await makeClientRig()
	try {
		failingReceipt(client, '628222@s.whatsapp.net')
		holder.transport.sendNode({
			tag: 'message',
			attrs: { id: 'F1288A', from: GROUP, participant: '999888@lid', participant_alt: '628222@s.whatsapp.net', type: 'chat' },
			content: []
		})
		await sleep(400)
		assert.equal(acksFor(rig, 'F1288A').length, 0, 'the failed canonical receipt must decline the ack so the server redelivers')
	} finally {
		await client.end().catch(() => {})
	}
})

test('fix1288: the identity-map link bridges the forms when the stanza carries no participant_alt', async () => {
	const { rig, client, holder } = await makeClientRig()
	try {
		// the receive pipeline installs this link from the stanza's alt claim before the ack decision
		client.identity.link('628222@s.whatsapp.net', '999888@lid')
		failingReceipt(client, '628222@s.whatsapp.net')
		holder.transport.sendNode({ tag: 'message', attrs: { id: 'F1288B', from: GROUP, participant: '999888@lid', type: 'chat' }, content: [] })
		await sleep(400)
		assert.equal(acksFor(rig, 'F1288B').length, 0)
	} finally {
		await client.end().catch(() => {})
	}
})

test('fix1288: a matching-participant handoff failure still declines (control)', async () => {
	const { rig, client, holder } = await makeClientRig()
	try {
		failingReceipt(client, '999888@lid')
		holder.transport.sendNode({ tag: 'message', attrs: { id: 'F1288C', from: GROUP, participant: '999888@lid', type: 'chat' }, content: [] })
		await sleep(400)
		assert.equal(acksFor(rig, 'F1288C').length, 0)
	} finally {
		await client.end().catch(() => {})
	}
})

test('fix1288: a successful handoff still acks (control)', async () => {
	const { rig, client, holder } = await makeClientRig()
	try {
		client.session.onNode('message', async (node) => {
			client.session.sendNode({ tag: 'receipt', attrs: { id: node.attrs.id, to: node.attrs.from, type: 'retry', participant: '628222@s.whatsapp.net' } })
		})
		holder.transport.sendNode({
			tag: 'message',
			attrs: { id: 'F1288D', from: GROUP, participant: '999888@lid', participant_alt: '628222@s.whatsapp.net', type: 'chat' },
			content: []
		})
		await sleep(400)
		assert.equal(acksFor(rig, 'F1288D').length, 1)
	} finally {
		await client.end().catch(() => {})
	}
})
