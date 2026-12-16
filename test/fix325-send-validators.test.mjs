// fix325-send-validators.test.mjs — batch 3.0.25 SEND
// regressions: HB-1004 addendum 278 (signal validators raw
// throws / empty ciphertext accepted), HB-899 addendum 17
// (install() accepted a revoked unsubscribe), HB-1004
// addendum 284 (readMessages Array.isArray on a revoked
// proxy threw raw). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'
const instantSleep = async () => {}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
		this.encryptResult = undefined
		this.groupResult = undefined
		this.sessionResult = undefined
	}
	async encryptForPeer(_peerId, protoBytes) {
		return this.encryptResult ?? { kind: 'msg', body: protoBytes }
	}
	async encryptForGroup(_g, plaintext) {
		return this.groupResult ?? plaintext
	}
	async createGroupSession() {
		return this.sessionResult ?? { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}
	async rotateGroupSession() {
		return this.sessionResult ?? { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 43 }
	}
	async processPeerBundle() {}
	async processGroupDistribution() {}
	async decryptFromPeer() {
		return this.plaintext
	}
	async decryptFromGroup() {
		return this.plaintext
	}
	async resetPeer() {}
	async peerSessionInfo() {
		return undefined
	}
	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() {
		return 4242
	}
	async generatePreKeys() {
		return []
	}
	async generateSignedPreKey() {
		return (await this.ownPreKeyBundle()).signedPreKey
	}
}

class FakePort {
	constructor(signal, unsubscribeOverride) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.unsubscribeOverride = unsubscribeOverride
	}
	sendNode(node) {
		this.sent.push(node)
		return undefined
	}
	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}
		set.add(handler)
		return this.unsubscribeOverride ?? (() => set.delete(handler))
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: { id: ME } }
	}
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	}
	messages() {
		return this.sent.filter((n) => n.tag === 'message')
	}
}

const makeRig = (unsubscribeOverride) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, unsubscribeOverride)
	const service = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: instantSleep })
	return { signal, port, service }
}

test('HB-1004 addendum 278: an empty 1:1 ciphertext body is refused, never framed', async () => {
	const { signal, port, service } = makeRig()
	service.start()
	signal.encryptResult = { kind: 'msg', body: new Uint8Array(0) }
	await assert.rejects(service.send(PEER, { text: 'x' }, { messageId: 'F325-V1' }), (error) => error.code === 'signal/encrypt-failed')
	assert.equal(port.messages().length, 0, 'no frame with an empty enc body leaves')
	service.dispose()
})

test('HB-1004 addendum 278: a ciphertext with a throwing body getter takes the structured verdict', async () => {
	const { signal, port, service } = makeRig()
	service.start()
	signal.encryptResult = {
		kind: 'msg',
		get body() {
			throw new TypeError('hostile getter')
		}
	}
	await assert.rejects(
		service.send(PEER, { text: 'x' }, { messageId: 'F325-V2' }),
		(error) => typeof error.code === 'string' && error.code.startsWith('signal/')
	)
	assert.equal(port.messages().length, 0, 'no frame leaves')
	service.dispose()
})

test('HB-1004 addendum 278: a revoked ciphertext body takes the structured verdict', async () => {
	const { signal, port, service } = makeRig()
	service.start()
	const { proxy, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3]), {})
	revoke()
	signal.encryptResult = { kind: 'msg', body: proxy }
	await assert.rejects(
		service.send(PEER, { text: 'x' }, { messageId: 'F325-V2b' }),
		(error) => error.code === 'signal/encrypt-failed'
	)
	assert.equal(port.messages().length, 0, 'no frame leaves')
	service.dispose()
})

test('HB-1004 addendum 278: an empty group ciphertext is refused, never framed', async () => {
	const { signal, port, service } = makeRig()
	service.start()
	signal.groupResult = new Uint8Array(0)
	await assert.rejects(service.send(GROUP, { text: 'x' }, { messageId: 'F325-V3', groupMembers: [PEER] }), (error) => error.code === 'signal/encrypt-failed')
	assert.equal(port.messages().filter((n) => n.attrs.to === GROUP).length, 0, 'no group frame with an empty enc body leaves')
	service.dispose()
})

test('HB-1004 addendum 278: an empty group distribution message is refused', async () => {
	const { signal, port, service } = makeRig()
	service.start()
	signal.sessionResult = { distributionMessage: new Uint8Array(0), keyId: 42 }
	await assert.rejects(service.send(GROUP, { text: 'x' }, { messageId: 'F325-V4', groupMembers: [PEER] }), (error) => error.code === 'signal/encrypt-failed')
	assert.equal(port.messages().filter((n) => n.attrs.to === GROUP).length, 0, 'no group frame leaves on an empty distribution')
	service.dispose()
})

test('HB-899 addendum 17: start() refuses a revoked unsubscribe from the port', () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	const { service } = makeRig(proxy)
	assert.throws(() => service.start(), (error) => typeof error.code === 'string')
})

test('HB-1004 addendum 284: readMessages refuses a revoked ids proxy structurally', async () => {
	const { service } = makeRig()
	service.start()
	const { proxy, revoke } = Proxy.revocable([], {})
	revoke()
	assert.throws(() => service.readMessages(PEER, proxy), (error) => error.code === 'messages/invalid-input')
	service.dispose()
})
