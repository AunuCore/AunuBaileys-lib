// fix320-sender-key-rotation.test.mjs — batch 3.0.20 item 593
// (HB-1044): our own sender key can be rotated, and a distribution
// handed to a late joiner carries the chain at its running
// iteration instead of the iteration-0 snapshot captured at
// creation. Before the fix the snapshot let a late joiner derive
// every pre-join message key, and a departed member kept deriving
// every future one because no rotation surface existed.
// Fully offline against the in-memory signal store + a stub
// service rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider, InMemorySignalStore, UnconnectedSignalProvider } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const SENDER_ID = '628111'
const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const C_JID = '628333@s.whatsapp.net'
const D_JID = '628444@s.whatsapp.net'
const SERVICE_GROUP = '120363000593@g.us'

const enc = (text) => new TextEncoder().encode(text)
const dec = (bytes) => new TextDecoder().decode(bytes)
const mkProvider = () => new EngineSignalProvider(new InMemorySignalStore())
const parseDistribution = (bytes) => JSON.parse(dec(bytes))

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

test('HB-1044 (a): rotating our own sender key mints a fresh key id, chain and signing key', async () => {
	const sender = mkProvider()
	const first = await sender.createGroupSession(GROUP)
	const firstDistribution = parseDistribution(first.distributionMessage)
	await sender.encryptForGroup(GROUP, enc('before-rotation-0'))
	await sender.encryptForGroup(GROUP, enc('before-rotation-1'))

	const rotated = await sender.rotateGroupSession(GROUP)
	const rotatedDistribution = parseDistribution(rotated.distributionMessage)
	assert.notEqual(rotated.keyId, first.keyId, 'rotation must mint a fresh key id')
	assert.equal(rotatedDistribution.keyId, rotated.keyId)
	assert.equal(rotatedDistribution.iteration, 0, 'the rotated chain starts at iteration 0')
	assert.notEqual(rotatedDistribution.chainKey, firstDistribution.chainKey, 'rotation must mint a fresh chain key')
	assert.notEqual(
		rotatedDistribution.signingPublicKey,
		firstDistribution.signingPublicKey,
		'rotation must mint a fresh signing key'
	)

	// createGroupSession after the rotated chain advanced reports
	// the running iteration of the NEW chain, not a stale snapshot.
	await sender.encryptForGroup(GROUP, enc('after-rotation-0'))
	const current = await sender.createGroupSession(GROUP)
	assert.equal(current.keyId, rotated.keyId)
	assert.equal(parseDistribution(current.distributionMessage).iteration, 1)

	// Rotating a group with no own session yet mints a usable one.
	const fresh = mkProvider()
	const minted = await fresh.rotateGroupSession(GROUP)
	const receiver = mkProvider()
	await receiver.processGroupDistribution(GROUP, SENDER_ID, minted.distributionMessage)
	const body = await fresh.encryptForGroup(GROUP, enc('minted-by-rotation'))
	assert.equal(dec(await receiver.decryptFromGroup(GROUP, SENDER_ID, body)), 'minted-by-rotation')
})

test('HB-1044 (b): a late joiner receiving the running-iteration distribution cannot decrypt pre-join ciphertext', async () => {
	const sender = mkProvider()
	await sender.createGroupSession(GROUP)
	const m0 = await sender.encryptForGroup(GROUP, enc('pre-join-0'))
	const m1 = await sender.encryptForGroup(GROUP, enc('pre-join-1'))
	const m2 = await sender.encryptForGroup(GROUP, enc('pre-join-2'))

	// The distribution a new member is handed now must carry the
	// chain at iteration 3, not the iteration-0 creation snapshot.
	const handedOut = await sender.createGroupSession(GROUP)
	assert.equal(parseDistribution(handedOut.distributionMessage).iteration, 3)

	const lateJoiner = mkProvider()
	await lateJoiner.processGroupDistribution(GROUP, SENDER_ID, handedOut.distributionMessage)
	for (const [label, body] of [['m0', m0], ['m1', m1], ['m2', m2]]) {
		await assert.rejects(
			lateJoiner.decryptFromGroup(GROUP, SENDER_ID, body),
			// HB-695 add. 10 (batch 3.0.24): a fresh install past
			// iteration 0 carries the evicted watermark, so
			// pre-join ciphertext answers no-sender-key (evicted)
			// rather than replayed-message; still refused.
			(err) => err instanceof SignalError && err.code === 'signal/no-sender-key',
			`pre-join ciphertext ${label} must not decrypt for the late joiner`
		)
	}

	// Control: messages sent after the join still decrypt.
	const m3 = await sender.encryptForGroup(GROUP, enc('post-join-3'))
	assert.equal(dec(await lateJoiner.decryptFromGroup(GROUP, SENDER_ID, m3)), 'post-join-3')
})

test('HB-1044 (c): a holder of the pre-rotation chain cannot decrypt post-rotation ciphertext', async () => {
	const sender = mkProvider()
	const first = await sender.createGroupSession(GROUP)
	const departed = mkProvider()
	await departed.processGroupDistribution(GROUP, SENDER_ID, first.distributionMessage)
	const m0 = await sender.encryptForGroup(GROUP, enc('while-member'))
	assert.equal(dec(await departed.decryptFromGroup(GROUP, SENDER_ID, m0)), 'while-member')

	// The member departs; the sender rotates and never hands the
	// new distribution to the departed member.
	await sender.rotateGroupSession(GROUP)
	const afterDeparture = await sender.encryptForGroup(GROUP, enc('after-departure'))
	await assert.rejects(
		departed.decryptFromGroup(GROUP, SENDER_ID, afterDeparture),
		(err) => err instanceof SignalError && err.code === 'signal/no-sender-key',
		'the departed member must not decrypt post-rotation ciphertext'
	)

	// A delayed copy of the replaced distribution cannot
	// resurrect the old chain as the live one on a receiver
	// that already rotated. HB-695 addendum 8: the first
	// replacement retains the old chain as a decryptable
	// fallback (its delayed copy promotes it back, and the
	// live chain keeps decrypting from the fallback slot);
	// the second replacement retires it for good.
	const rotated = await sender.createGroupSession(GROUP)
	const remaining = mkProvider()
	await remaining.processGroupDistribution(GROUP, SENDER_ID, first.distributionMessage)
	await remaining.processGroupDistribution(GROUP, SENDER_ID, rotated.distributionMessage)
	await remaining.processGroupDistribution(GROUP, SENDER_ID, first.distributionMessage)
	const stillLive = await sender.encryptForGroup(GROUP, enc('still-live'))
	assert.equal(
		dec(await remaining.decryptFromGroup(GROUP, SENDER_ID, stillLive)),
		'still-live',
		'the live chain keeps decrypting after the delayed copy promotes the fallback'
	)
	// The live chain's redistribution promotes it back to
	// current, and the next rotation pushes the old chain
	// out of the fallback slot into retirement.
	const redistributed = await sender.createGroupSession(GROUP)
	await remaining.processGroupDistribution(GROUP, SENDER_ID, redistributed.distributionMessage)
	const rotatedAgain = await sender.rotateGroupSession(GROUP)
	await remaining.processGroupDistribution(GROUP, SENDER_ID, rotatedAgain.distributionMessage)
	await assert.rejects(
		remaining.processGroupDistribution(GROUP, SENDER_ID, first.distributionMessage),
		(err) => err instanceof SignalError && err.code === 'signal/distribution-stale',
		'the retired distribution must stay retired'
	)
})

test('HB-1044 (d): a remaining member handed the rotation distribution keeps decrypting new messages', async () => {
	const sender = mkProvider()
	const first = await sender.createGroupSession(GROUP)
	const member = mkProvider()
	await member.processGroupDistribution(GROUP, SENDER_ID, first.distributionMessage)
	const m0 = await sender.encryptForGroup(GROUP, enc('old-chain'))
	assert.equal(dec(await member.decryptFromGroup(GROUP, SENDER_ID, m0)), 'old-chain')

	const rotated = await sender.rotateGroupSession(GROUP)
	await member.processGroupDistribution(GROUP, SENDER_ID, rotated.distributionMessage)
	const m1 = await sender.encryptForGroup(GROUP, enc('new-chain-0'))
	const m2 = await sender.encryptForGroup(GROUP, enc('new-chain-1'))
	assert.equal(dec(await member.decryptFromGroup(GROUP, SENDER_ID, m1)), 'new-chain-0')
	assert.equal(dec(await member.decryptFromGroup(GROUP, SENDER_ID, m2)), 'new-chain-1')
})

test('HB-1044: the unconnected provider refuses rotation like every other operation', async () => {
	const provider = new UnconnectedSignalProvider()
	await assert.rejects(
		provider.rotateGroupSession(GROUP),
		(err) => err instanceof SignalError && err.code === 'signal/not-connected'
	)
})

// ---- service trigger: a shrinking member list rotates before distributing ----

class StubSignal {
	constructor() {
		this.keyId = 1
		this.rotateCalls = []
		this.encryptCalls = []
	}

	async encryptForPeer(peerId, plaintext) {
		this.encryptCalls.push(peerId)
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			registrationId: 1,
			identityKey: new Uint8Array([1]),
			signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) },
			preKey: { keyId: 1, publicKey: new Uint8Array([4]) }
		}
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, this.keyId]), keyId: this.keyId }
	}

	async rotateGroupSession(groupId) {
		this.rotateCalls.push(groupId)
		this.keyId += 1
		return { distributionMessage: new Uint8Array([1, this.keyId]), keyId: this.keyId }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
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

	async resetPeer() {}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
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
		return { me: { id: SELF } }
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}

	distributionFramesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

test('HB-1044 (service): a shrinking member list rotates the sender key before the next distribution', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const service = new MessagesService(port, new TypedBus(), { sleep: () => Promise.resolve() })
	service.start()
	try {
		await service.send(SERVICE_GROUP, { text: 'first' }, { groupMembers: [B_JID, C_JID] })
		assert.equal(signal.rotateCalls.length, 0, 'no rotation while membership is stable')
		assert.equal(port.distributionFramesTo(B_JID).length, 1)
		assert.equal(port.distributionFramesTo(C_JID).length, 1)

		// C departs: the next send names only B. The service must
		// rotate first, re-supply B under the new chain, and hand
		// C nothing.
		await service.send(SERVICE_GROUP, { text: 'second' }, { groupMembers: [B_JID] })
		assert.deepEqual(signal.rotateCalls, [SERVICE_GROUP], 'membership shrink must rotate exactly once')
		assert.equal(port.distributionFramesTo(B_JID).length, 2, 'the remaining member is re-supplied under the new chain')
		assert.equal(port.distributionFramesTo(C_JID).length, 1, 'the departed member receives no new distribution')

		// Control: the same member list again — no further
		// rotation, no redundant distribution.
		await service.send(SERVICE_GROUP, { text: 'third' }, { groupMembers: [B_JID] })
		assert.equal(signal.rotateCalls.length, 1)
		assert.equal(port.distributionFramesTo(B_JID).length, 2)

		// Control: growth does not rotate; only the new member is
		// supplied (the running-iteration distribution keeps
		// pre-join history closed at the provider layer).
		await service.send(SERVICE_GROUP, { text: 'fourth' }, { groupMembers: [B_JID, D_JID] })
		assert.equal(signal.rotateCalls.length, 1, 'membership growth must not rotate')
		assert.equal(port.distributionFramesTo(D_JID).length, 1)
		assert.equal(port.distributionFramesTo(B_JID).length, 2)
	} finally {
		service.dispose()
	}
})

test('HB-1044: no unhandled rejections leaked', () => {
	assert.equal(unhandled, 0)
})
