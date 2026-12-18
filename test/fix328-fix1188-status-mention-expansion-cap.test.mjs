// fix1188 (HB-1082 addendum 2): expanding a status
// mention group into the audience silently truncated at
// the 256 cap — groupParticipantsOf broke out of the walk
// with no verdict, so a 300-member mention group produced
// a 256-member status send and the caller never learned
// 44 members were dropped. An over-cap expansion now
// refuses structurally (messages/invalid-input), and an
// exhausted examination budget refuses as
// messages/group-participants-failed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'
const GROUP2 = '120363123456789013@g.us'
const instantSleep = () => Promise.resolve()
const enc = new TextEncoder()

class StubSignal {
	async encryptForPeer(peerId) {
		return { kind: 'msg', body: enc.encode(`CT:${peerId}`) }
	}

	async decryptFromPeer() {
		throw new SignalError('decrypt-failed', 'unused in send test')
	}

	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }
	}

	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		throw new SignalError('decrypt-failed', 'unused in send test')
	}

	async resetPeer() {}
	async peerSessionInfo() {
		return { registrationId: 4242, baseKey: 'base-key' }
	}

	async identityKeyPair() {
		const publicKey = new Uint8Array(33)
		publicKey[0] = 5
		publicKey.fill(12, 1)
		return { publicKey, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal, identity) {
		this.signal = signal
		this.identity = identity
		this.meJid = SELF
		this.sent = []
		this.handlers = new Map()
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
		return { me: { id: this.meJid } }
	}

	async query() {
		throw new Error('query is not used')
	}

	sendNode(node) {
		this.sent.push(node)
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	framesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const entryJidsOf = (frame) => {
	const parts = (frame?.content ?? []).find((child) => child.tag === 'participants')
	if (!parts) {
		return []
	}

	return (parts.content ?? []).map((entry) => entry.attrs.jid)
}

const makeService = () => {
	const members300 = Array.from({ length: 300 }, (_, index) => `628${100000 + index}@s.whatsapp.net`)
	const members10 = Array.from({ length: 10 }, (_, index) => `628${200000 + index}@s.whatsapp.net`)
	const port = new FakePort(new StubSignal(), new IdentityMap())
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, {
		sleep: instantSleep,
		store: new MemoryMessageStore(),
		groupParticipants: async (groupId) => (groupId === GROUP ? members300 : members10)
	})
	service.start()
	return { port, service }
}

test('fix1188: a 300-member status mention group refuses instead of silently truncating', async () => {
	const { port, service } = makeService()
	await assert.rejects(
		() => service.send('status@broadcast', { text: 'status-300' }, { statusMentions: [GROUP] }),
		(error) => error?.code === 'messages/invalid-input'
	)
	assert.equal(port.framesTo('status@broadcast').length, 0)
	service.dispose()
})

test('fix1188 control: a 10-member status mention group sends to all 10', async () => {
	const { port, service } = makeService()
	await service.send('status@broadcast', { text: 'status-10' }, { statusMentions: [GROUP2] })
	assert.equal(entryJidsOf(port.framesTo('status@broadcast')[0]).length, 10)
	service.dispose()
})

test('fix1188 control: an explicit 257-member audience refuses as before', async () => {
	const { service } = makeService()
	const audience257 = Array.from({ length: 257 }, (_, index) => `628${300000 + index}@s.whatsapp.net`)
	await assert.rejects(
		() => service.send('status@broadcast', { text: 'status-explicit' }, { statusAudience: audience257 }),
		(error) => error?.code === 'messages/invalid-input'
	)
	service.dispose()
})
