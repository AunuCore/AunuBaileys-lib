// fix328-fix1168 — batch 3.0.28 item 2 (HB-614 addendum 22):
// a retry-receipt bundle whose signed-pre-key signature is
// invalid used to reset the peer's session and TOFU pin
// BEFORE the bundle was validated, whenever its
// registration id disagreed with the stored session's —
// the injection then failed and the healthy session was
// already destroyed on unvalidated wire evidence. The
// bundle is now injected first; only the engine's
// identity-changed verdict (raised after signature
// validation) resets and re-injects. Trials fail without
// the fix; controls pin the valid-reinstall recovery.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const instantSleep = () => Promise.resolve()
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

class StubSignal {
	constructor() {
		this.bundleAttempts = []
		this.bundleLanded = []
		this.resetPeerIds = []
		this.identityChangedUntilReset = false
		this.storedRegistrationId = 4242
		this.bundleError = undefined
	}

	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle(peerId, bundle) {
		this.bundleAttempts.push({ peerId, registrationId: bundle.registrationId })
		if (this.bundleError !== undefined) {
			throw this.bundleError
		}

		if (this.identityChangedUntilReset && !this.resetPeerIds.includes(peerId)) {
			throw new SignalError('identity-changed', 'the peer bundle identity key does not match the pinned identity key; resetPeer is the recovery')
		}

		this.bundleLanded.push(peerId)
		this.storedRegistrationId = bundle.registrationId
	}

	async ownPreKeyBundle() {
		return {
			registrationId: 1,
			identityKey: new Uint8Array([1]),
			signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) },
			preKey: { keyId: 1, publicKey: new Uint8Array([4]) }
		}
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
		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async peerSessionInfo() {
		return { registrationId: this.storedRegistrationId, baseKey: 'base-key' }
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

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const makeService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const service = new MessagesService(port, new TypedBus(), { sleep: instantSleep })
	service.start()
	return { signal, port, service }
}

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const retryReceiptWithBundle = (id, registrationId) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [
		{ tag: 'registration', attrs: {}, content: beBytes(registrationId, 4) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
						{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
						{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
					]
				},
				{
					tag: 'prekey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
						{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
					]
				}
			]
		}
	]
})

const invalidBundleError = () => new SignalError('invalid-bundle', 'peer pre-key bundle is invalid: signedPreKey.signature does not verify against identityKey')

test('fix1168: a signature-invalid bundle with a registration mismatch resets nothing', async () => {
	const { signal, port, service } = makeService()
	signal.bundleError = invalidBundleError()
	const sent = await service.send(PEER, { text: 'tersimpan' })
	port.inject(retryReceiptWithBundle(sent.id, 9999))
	await settle()
	assert.ok(signal.bundleAttempts.length >= 1)
	assert.deepEqual(signal.bundleLanded, [])
	assert.deepEqual(signal.resetPeerIds, [])
	service.dispose()
})

test('fix1168 control: a valid reinstall bundle still resets and lands', async () => {
	const { signal, port, service } = makeService()
	signal.identityChangedUntilReset = true
	const sent = await service.send(PEER, { text: 'tersimpan' })
	const framesBefore = port.messagesTo(PEER).length
	port.inject(retryReceiptWithBundle(sent.id, 9999))
	for (let i = 0; i < 100 && port.messagesTo(PEER).length === framesBefore; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	assert.ok(signal.resetPeerIds.length >= 1)
	assert.deepEqual(signal.bundleLanded, ['628222.0'])
	assert.equal(port.messagesTo(PEER).length, framesBefore + 1)
	service.dispose()
})
