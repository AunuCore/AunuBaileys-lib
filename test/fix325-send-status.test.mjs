// fix325-send-status.test.mjs — batch 3.0.25 SEND
// regressions: HB-809 addenda 6 + 8 (status audience
// judged before the first encryption — a later self entry
// used to burn earlier peers' ratchets), HB-1057
// addendum 4 (status fan-out total entry cap judged
// pre-encrypt). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const instantSleep = async () => {}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
		this.encryptSlots = []
	}
	async encryptForPeer(peerId, protoBytes) {
		this.encryptSlots.push(peerId)
		return { kind: 'msg', body: protoBytes }
	}
	async encryptForGroup(_g, plaintext) {
		return plaintext
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}
	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 43 }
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
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.credsReadable = true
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
		return () => set.delete(handler)
	}
	state() {
		return 'registered'
	}
	creds() {
		return this.credsReadable ? { me: { id: ME } } : undefined
	}
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	}
	messages() {
		return this.sent.filter((n) => n.tag === 'message')
	}
}

const makeRig = (extraOptions = {}, store = new MemoryMessageStore()) => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const service = new MessagesService(port, new TypedBus(), { store, sleep: instantSleep, ...extraOptions })
	service.start()
	return { signal, port, service }
}

test('HB-809 addenda 6+8: a self entry late in the audience refuses before any peer encrypt', async () => {
	const flippingStore = {
		inner: new MemoryMessageStore(),
		port: undefined,
		upsert(chatId, message) {
			return this.inner.upsert(chatId, message)
		},
		get(chatId, id) {
			if (this.port !== undefined) this.port.credsReadable = true
			return this.inner.get(chatId, id)
		},
		getInbound(chatId, id) {
			return this.inner.getInbound(chatId, id)
		}
	}
	const rig = makeRig({}, flippingStore)
	flippingStore.port = rig.port
	rig.port.credsReadable = false
	await assert.rejects(
		rig.service.send('status@broadcast', { text: 's' }, { messageId: 'F325-ST1', statusAudience: [PEER, ME] }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.deepEqual(rig.signal.encryptSlots, [], 'the earlier peer was never encrypted for')
	assert.equal(rig.service.deadLetters().length, 0, 'no dead letter')
	rig.service.dispose()
})

test('HB-1057 addendum 4: a status fan-out past the total entry cap refuses pre-encrypt', async () => {
	const devicesOf = (account) => {
		const user = account.split('@')[0]
		return Array.from({ length: 64 }, (_v, i) => (i === 0 ? account : `${user}:${i}@s.whatsapp.net`))
	}
	const rig = makeRig({ deviceRoster: async (jid) => devicesOf(jid) })
	const audience = Array.from({ length: 17 }, (_v, i) => `62820${String(i).padStart(2, '0')}@s.whatsapp.net`)
	await assert.rejects(
		rig.service.send('status@broadcast', { text: 's' }, { messageId: 'F325-ST2', statusAudience: audience }),
		(error) => error.code === 'messages/invalid-input'
	)
	assert.deepEqual(rig.signal.encryptSlots, [], 'no encryption ran for an over-cap fan-out')
	assert.equal(rig.port.messages().length, 0, 'no frame leaves')
	rig.service.dispose()
})

test('HB-1057 addendum 4 control: a fan-out at the cap still posts', async () => {
	const devicesOf = (account) => {
		const user = account.split('@')[0]
		return Array.from({ length: 64 }, (_v, i) => (i === 0 ? account : `${user}:${i}@s.whatsapp.net`))
	}
	const rig = makeRig({ deviceRoster: async (jid) => devicesOf(jid) })
	const audience = Array.from({ length: 16 }, (_v, i) => `62820${String(i).padStart(2, '0')}@s.whatsapp.net`)
	const posted = await rig.service.send('status@broadcast', { text: 's' }, { messageId: 'F325-ST3', statusAudience: audience })
	assert.ok(posted.id, 'the at-cap post resolves')
	assert.equal(rig.signal.encryptSlots.length, 1024, 'every capped entry encrypted once')
	rig.service.dispose()
})
