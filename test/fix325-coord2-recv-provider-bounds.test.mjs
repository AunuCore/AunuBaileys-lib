// fix325-coord2-recv-provider-bounds.test.mjs — batch
// 3.0.25 COORD2 item 277 (HB-1043 addendum 18): four Signal
// provider awaits on the receive path now race the service
// time bound — processGroupDistribution (timeout =
// commit-failed + ACK_DECLINED), peerSessionInfo (timeout =
// no evidence), ownPreKeyBundle/identityKeyPair/
// registrationId (timeout = session-reset-failed) and
// resetPeer in recoverPeerSession (timeout =
// session-reset-failed). Before this slice a provider that
// never settled hung the stanza with no verdict at all.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { buildSenderKeyDistributionProto } from '../dist/esm/services/message-proto.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'

const instantSleep = () => Promise.resolve()
const hang = () => new Promise(() => {})

const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 120; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const key33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

class StubSignal {
	constructor() {
		this.distributionHang = false
		this.sessionInfoHang = false
		this.bundleHang = false
		this.resetHang = false
		this.decryptError = undefined
		this.decryptBytes = undefined
		this.resetPeerIds = []
	}

	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		if (this.decryptError !== undefined) {
			throw this.decryptError
		}

		return this.decryptBytes ?? buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		if (this.bundleHang) {
			return hang()
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: key33(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: key33(10) } }]
		}
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }
	}

	async processGroupDistribution() {
		if (this.distributionHang) {
			return hang()
		}
	}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
		if (this.resetHang) {
			return hang()
		}
	}

	async peerSessionInfo() {
		if (this.sessionInfoHang) {
			return hang()
		}

		return { registrationId: 4242, baseKey: 'base-key' }
	}

	async identityKeyPair() {
		return { publicKey: key33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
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
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	sendNode(node) {
		this.sent.push(node)
	}

	inject(node) {
		const results = []
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			results.push(handler(node))
		}

		return results
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const makeService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { decryptFailures: [], escalations: [], resetFailed: [], retryNotFound: [], upserts: [] }
	bus.on('messages.decrypt-failure', (event) => events.decryptFailures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalations.push(event))
	bus.on('messages.session-reset-failed', (event) => events.resetFailed.push(event))
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: instantSleep, lockTimeoutMs: 40 })
	service.start()
	return { signal, port, bus, events, service }
}

const incomingMessage = (id) => ({
	tag: 'message',
	attrs: { from: B_JID, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: new Uint8Array([1, 2, 3]) }]
})

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

test('item 277: a hanging group-distribution processing settles as commit-failed + ACK_DECLINED', async () => {
	const { signal, port, events, service } = makeService()
	signal.distributionHang = true
	signal.decryptBytes = buildSenderKeyDistributionProto(GROUP, new Uint8Array([4, 5, 6]))
	const [result] = port.inject(incomingMessage('DIST-1'))
	const verdict = await Promise.race([result, new Promise((resolve) => setTimeout(() => resolve('still-pending'), 800))])
	assert.notEqual(verdict, 'still-pending', 'the stanza settles instead of hanging on the provider')
	assert.equal(typeof verdict, 'symbol', 'the ack is declined so the distribution redelivers')
	await waitFor(() => events.decryptFailures.length === 1, 'the distribution failure surfaces')
	assert.equal(events.decryptFailures[0].code, 'messages/distribution-timeout')
	assert.equal(events.upserts.length, 0, 'the uncommitted distribution commits nothing')
	service.dispose()
})

test('item 277: a hanging session introspection is no evidence — the re-send proceeds', async () => {
	const { signal, port, events, service } = makeService()
	const sent = await service.send(B_JID, { text: 'tersimpan' })
	const framesBefore = port.messagesTo(B_JID).length
	signal.sessionInfoHang = true
	port.inject({
		tag: 'receipt',
		attrs: { from: B_JID, id: sent.id, type: 'retry' },
		content: [{ tag: 'registration', attrs: {}, content: beBytes(9999, 4) }]
	})
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the re-send leaves despite the hanging introspection')
	assert.deepEqual(signal.resetPeerIds, [], 'no evidence, no reset')
	assert.equal(events.retryNotFound.length, 0)
	service.dispose()
})

test('item 277: a hanging recovery bundle build settles as session-reset-failed', async () => {
	const { signal, port, events, service } = makeService()
	signal.decryptError = new SignalError('bad-mac', 'scripted decrypt failure')
	signal.bundleHang = true
	for (const id of ['F-1', 'F-2', 'F-3']) {
		port.inject(incomingMessage(id))
	}

	await waitFor(() => events.resetFailed.length === 1, 'the recovery verdict surfaces')
	assert.equal(events.resetFailed[0].code, 'messages/recovery-bundle-unavailable')
	assert.equal(events.escalations.length, 1, 'the escalation fired at the threshold')
	assert.equal(port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry').length, 0, 'no retry receipt without a bundle')
	service.dispose()
})

test('item 277: a hanging resetPeer settles as session-reset-failed with the timeout code', async () => {
	const { signal, port, events, service } = makeService()
	signal.decryptError = new SignalError('bad-mac', 'scripted decrypt failure')
	signal.resetHang = true
	for (const id of ['R-1', 'R-2', 'R-3']) {
		port.inject(incomingMessage(id))
	}

	await waitFor(() => events.resetFailed.length === 1, 'the reset verdict surfaces')
	assert.equal(events.resetFailed[0].code, 'messages/session-reset-timeout')
	assert.equal(signal.resetPeerIds.length, 1, 'the reset was attempted exactly once')
	assert.equal(port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry').length, 0, 'no retry receipt after a failed reset')
	service.dispose()
})

test('item 277: healthy providers keep the pre-fix verdicts (control)', async () => {
	const { signal, port, events, service } = makeService()
	signal.decryptError = new SignalError('bad-mac', 'scripted decrypt failure')
	for (const id of ['C-1', 'C-2', 'C-3']) {
		port.inject(incomingMessage(id))
	}

	await waitFor(() => port.sent.some((node) => node.tag === 'receipt' && node.attrs.type === 'retry'), 'the recovery retry receipt leaves')
	assert.equal(events.resetFailed.length, 0, 'no reset failure on the healthy path')
	assert.equal(signal.resetPeerIds.length, 1)
	service.dispose()
})
