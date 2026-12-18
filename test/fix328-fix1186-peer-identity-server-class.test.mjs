// fix1186 (HB-684 addendum 7): send-side peer identity was
// blind to the server class — peerIdFromJid dropped the
// server, so a phone-number peer `628222@s.whatsapp.net`
// and an unlinked LID peer `628222@lid` shared one session
// slot, one device-roster key, one sameAccount verdict and
// one distribution-record key. A send to the LID peer
// encrypted under the PN peer's session, read the PN
// peer's roster (plaintext to the wrong account's device),
// and a distribution recorded for the PN peer excused the
// LID peer from receiving the sender key. Session-slot
// names, canonical peer ids, roster keys and account
// comparisons are now class-qualified (LID names carry a
// `lid-` prefix); linked spellings still canonicalise to
// the PN slot, and the unqualified slot remains a decrypt
// candidate where success proves ownership.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const A_PN = '628222@s.whatsapp.net'
const B_LID = '628222@lid'
const C_PN = '628333@s.whatsapp.net'
const GROUP = '120363123456789012@g.us'
const GROUP2 = '120363123456789013@g.us'
const instantSleep = () => Promise.resolve()
const enc = new TextEncoder()
const dec = new TextDecoder()

class StubSignal {
	constructor(sessions = new Set()) {
		this.sessions = sessions
		this.encryptSlots = []
	}

	async encryptForPeer(peerId) {
		this.encryptSlots.push(peerId)
		if (this.sessions.has(peerId)) {
			return { kind: 'msg', body: enc.encode(`CT:${peerId}`) }
		}

		throw new SignalError('no-session', 'no session record is stored for this peer')
	}

	async decryptFromPeer() {
		throw new SignalError('decrypt-failed', 'unused in send test')
	}

	async processPeerBundle(peerId) {
		this.sessions.add(peerId)
	}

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

	async resetPeer(peerId) {
		this.sessions.delete(peerId)
	}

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

const makeService = (signal) => {
	const port = new FakePort(signal, new IdentityMap())
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep, store: new MemoryMessageStore() })
	service.start()
	return { port, service }
}

const entryJidsOf = (frame) => {
	const parts = (frame?.content ?? []).find((child) => child.tag === 'participants')
	if (!parts) {
		return []
	}

	return (parts.content ?? []).map((entry) => entry.attrs.jid)
}

const encBodiesOf = (frame) => {
	const parts = (frame?.content ?? []).find((child) => child.tag === 'participants')
	if (parts) {
		return (parts.content ?? []).map((entry) => dec.decode(entry.content?.[0]?.content ?? new Uint8Array()))
	}

	const single = (frame?.content ?? []).find((child) => child.tag === 'enc')
	return single ? [dec.decode(single.content ?? new Uint8Array())] : []
}

test('fix1186 K1a: a send to the LID peer does not encrypt under the same-digits PN session', async () => {
	const signal = new StubSignal(new Set(['628222.0']))
	const { port, service } = makeService(signal)
	await assert.rejects(() => service.send(B_LID, { text: 'untuk-B' }), (error) => error?.code === 'messages/no-session')
	assert.equal(port.framesTo(B_LID).length, 0)
	assert.ok(!encBodiesOf(port.framesTo(B_LID)[0]).includes('CT:628222.0'))
	service.dispose()
})

test('fix1186 K1a control: the PN peer still encrypts under its own session', async () => {
	const signal = new StubSignal(new Set(['628222.0']))
	const { port, service } = makeService(signal)
	await service.send(A_PN, { text: 'untuk-A' })
	assert.deepEqual(encBodiesOf(port.framesTo(A_PN)[0]), ['CT:628222.0'])
	service.dispose()
})

test('fix1186 K1b: the PN peer roster is not read for a send to the LID peer', async () => {
	const signal = new StubSignal(new Set(['628222.0', '628222.5', 'lid-628222.0']))
	const { port, service } = makeService(signal)
	service.noteDevices(A_PN, ['628222:5@s.whatsapp.net'])
	await service.send(B_LID, { text: 'rahasia-B' })
	const frame = port.framesTo(B_LID)[0]
	assert.deepEqual(entryJidsOf(frame), [])
	assert.deepEqual(encBodiesOf(frame), ['CT:lid-628222.0'])
	service.dispose()
})

test('fix1186 K1c: cross-class peerDevices are refused as foreign devices', async () => {
	const signal = new StubSignal(new Set(['628222.0', '628222.5']))
	const { port, service } = makeService(signal)
	await assert.rejects(
		() => service.send(A_PN, { text: 'untuk-A' }, { peerDevices: ['628222:5@lid'] }),
		(error) => error?.code === 'messages/invalid-input'
	)
	assert.equal(port.framesTo(A_PN).length, 0)
	service.dispose()
})

test('fix1186 K1c control: same-class peerDevices still fan out', async () => {
	const signal = new StubSignal(new Set(['628222.0', '628222.5']))
	const { port, service } = makeService(signal)
	await service.send(A_PN, { text: 'untuk-A' }, { peerDevices: ['628222:5@s.whatsapp.net'] })
	assert.deepEqual(entryJidsOf(port.framesTo(A_PN)[0]), ['628222@s.whatsapp.net', '628222:5@s.whatsapp.net'])
	service.dispose()
})

test('fix1186 K1d: a distribution recorded for the PN peer does not excuse the LID peer', async () => {
	const signal = new StubSignal(new Set(['628222.0', 'lid-628222.0', '628333.0']))
	const { port, service } = makeService(signal)
	await service.send(GROUP, { text: 'grup-1' }, { groupMembers: [A_PN] })
	assert.equal(port.framesTo(A_PN).length, 1)
	await service.send(GROUP, { text: 'grup-2' }, { groupMembers: [B_LID] })
	assert.equal(port.framesTo(B_LID).length, 1)
	service.dispose()
})

test('fix1186 K1d control: an unrelated member receives its distribution', async () => {
	const signal = new StubSignal(new Set(['628333.0']))
	const { port, service } = makeService(signal)
	await service.send(GROUP2, { text: 'grup-ctl' }, { groupMembers: [C_PN] })
	assert.equal(port.framesTo(C_PN).length, 1)
	service.dispose()
})
