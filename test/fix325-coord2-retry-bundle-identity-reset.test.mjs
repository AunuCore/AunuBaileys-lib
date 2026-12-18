// fix325-coord2-retry-bundle-identity-reset.test.mjs —
// batch 3.0.25 COORD2 item 278 (HB-614 addendum 20): a
// retry receipt carrying a complete bundle from a peer
// that reinstalled used to have its bundle refused by the
// identity pin ('signal/identity-changed') and the refusal
// swallowed — the re-send then left under the stale
// session only the old peer could read, burning the whole
// cap. The injection now recovers: on a registration-id
// mismatch against the stored session, or on the engine's
// identity-changed refusal, the session candidates reset
// and the bundle injects once more before the re-send.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_SLOT = '628222.0'

const instantSleep = () => Promise.resolve()

const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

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
		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async peerSessionInfo() {
		return { registrationId: this.storedRegistrationId, baseKey: 'base-key' }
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
	const bus = new TypedBus()
	const events = { retryNotFound: [], unresolvable: [] }
	bus.on('messages.retry-not-found', (event) => events.retryNotFound.push(event))
	bus.on('messages.retry-unresolvable', (event) => events.unresolvable.push(event))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, service }
}

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const retryBundleChildren = (registrationId) => [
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

const retryReceiptWithBundle = (id, registrationId) => ({
	tag: 'receipt',
	attrs: { from: B_JID, id, type: 'retry' },
	content: retryBundleChildren(registrationId)
})

test('item 278: an identity-changed bundle resets the session and injects before the re-send', async () => {
	const { signal, port, service } = makeService()
	signal.identityChangedUntilReset = true
	const sent = await service.send(B_JID, { text: 'tersimpan' })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptWithBundle(sent.id, 4242))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the re-send leaves')
	assert.ok(signal.resetPeerIds.includes(B_SLOT), 'the stale session slot was reset')
	assert.deepEqual(signal.bundleLanded, [B_SLOT], 'the bundle landed after the reset')
	assert.equal(signal.bundleAttempts.length, 2, 'one refused injection, one re-injection — never a loop')
	service.dispose()
})

test('item 278: a bundle registration mismatch injects first and resets only on the identity verdict (HB-614 add. 22)', async () => {
	const { signal, port, service } = makeService()
	signal.storedRegistrationId = 1111
	const sent = await service.send(B_JID, { text: 'tersimpan' })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptWithBundle(sent.id, 4242))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the re-send leaves')
	// HB-614 add. 22 (3.0.28): the bundle is injected first;
	// a registration disagreement alone no longer resets —
	// the engine rebuilds the session from the validated
	// bundle, and only its identity-changed verdict (the
	// sibling test below) draws the reset + re-injection.
	assert.deepEqual(signal.resetPeerIds, [], 'no pre-reset on unvalidated registration evidence')
	assert.deepEqual(signal.bundleLanded, [B_SLOT], 'the bundle landed')
	assert.equal(signal.bundleAttempts.length, 1, 'the single injection landed')
	service.dispose()
})

test('item 278: a matching bundle injects once with no reset (control)', async () => {
	const { signal, port, service } = makeService()
	const sent = await service.send(B_JID, { text: 'tersimpan' })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptWithBundle(sent.id, 4242))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the re-send leaves')
	assert.deepEqual(signal.resetPeerIds, [], 'no reset for a matching registration')
	assert.deepEqual(signal.bundleLanded, [B_SLOT])
	assert.equal(signal.bundleAttempts.length, 1)
	service.dispose()
})

test('item 278: a non-identity injection failure keeps the historical verdict (no reset, re-send still runs)', async () => {
	const { signal, port, service } = makeService()
	signal.bundleError = new SignalError('session-init-failed', 'scripted bundle corruption')
	const sent = await service.send(B_JID, { text: 'tersimpan' })
	const framesBefore = port.messagesTo(B_JID).length
	port.inject(retryReceiptWithBundle(sent.id, 4242))
	await waitFor(() => port.messagesTo(B_JID).length === framesBefore + 1, 'the re-send leaves under the existing session')
	assert.deepEqual(signal.resetPeerIds, [], 'a corruption verdict never resets a healthy pin')
	assert.deepEqual(signal.bundleLanded, [])
	assert.equal(signal.bundleAttempts.length, 1, 'no re-injection for a non-identity failure')
	service.dispose()
})
