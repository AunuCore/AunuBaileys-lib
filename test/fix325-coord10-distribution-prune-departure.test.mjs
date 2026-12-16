// fix325-coord10-distribution-prune-departure.test.mjs —
// batch 3.0.25 COORD10 item 353 (HB-1044 addendum 14).
//
// Companion churn pushed the per-group distribution record
// past its 1024-form cap: pruneDistributionMembers evicted
// the oldest device forms, and an account whose every form
// was evicted vanished from the only membership memory the
// departure check consulted. When that account then truly
// departed, no sender-key rotation fired and it kept
// decrypting under the old chain. Departure detection now
// also consults an account-level baseline the prune cannot
// evict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const GROUP = '120363000353@g.us'
const SELF = '628999@s.whatsapp.net'
const VICTIM_USER = '628100000'
const FILLER_COUNT = 1023

const jid = (user, device) => (device === 0 ? `${user}@s.whatsapp.net` : `${user}:${device}@s.whatsapp.net`)
const fillerUser = (index) => `628${200000 + index}`
const members = (victimDevice, fillerDevice) => [
	jid(VICTIM_USER, victimDevice),
	...Array.from({ length: FILLER_COUNT }, (_, index) => jid(fillerUser(index), fillerDevice))
]
const fillersOnly = (device) => Array.from({ length: FILLER_COUNT }, (_, index) => jid(fillerUser(index), device))

class StubSignal {
	constructor() {
		this.keyId = 100
		this.rotateCalls = []
	}

	async encryptForPeer(peerId, plaintext) {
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
		return { distributionMessage: new Uint8Array([1, this.keyId & 0xff]), keyId: this.keyId }
	}

	async rotateGroupSession(groupId) {
		this.rotateCalls.push(groupId)
		this.keyId += 1
		return { distributionMessage: new Uint8Array([1, this.keyId & 0xff]), keyId: this.keyId }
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
}

test('item 353 / HB-1044 add. 14: a departure after prune eviction still rotates the sender key', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const service = new MessagesService(port, new TypedBus(), { sleep: () => Promise.resolve() })
	service.start()
	try {
		// Send 1: every account named by its primary form.
		// The record fills to exactly the 1024-form cap.
		await service.send(GROUP, { text: 'satu' }, { groupMembers: members(0, 0) })
		assert.equal(signal.rotateCalls.length, 0)

		// Sends 2-3: companion churn — every account is
		// re-named by a fresh device form, each send adds
		// 1024 new forms and the prune evicts the previous
		// generation of forms. Nobody departed, so no
		// rotation may fire.
		await service.send(GROUP, { text: 'dua' }, { groupMembers: members(1, 1) })
		await service.send(GROUP, { text: 'tiga' }, { groupMembers: members(2, 2) })
		assert.equal(signal.rotateCalls.length, 0, 'device-form churn alone never rotates')

		// Send 4: the victim is named by its already-recorded
		// :2 form while every filler churns to :3. The 1023
		// new filler forms push the record past the cap and
		// the prune evicts the oldest forms — the victim's
		// only recorded form among them — while the victim
		// is still a member.
		await service.send(GROUP, { text: 'empat' }, { groupMembers: members(2, 3) })
		assert.equal(signal.rotateCalls.length, 0, 'the victim is still a member: no rotation yet')

		// Send 5: the victim truly departs. Its device forms
		// are gone from the pruned record, but the account
		// baseline still names it as a holder — the chain
		// must rotate before this send distributes.
		await service.send(GROUP, { text: 'lima' }, { groupMembers: fillersOnly(3) })
		assert.deepEqual(signal.rotateCalls, [GROUP], 'the evicted holder\'s departure rotates the sender key')

		// Control: stable membership afterwards rotates no
		// further.
		await service.send(GROUP, { text: 'enam' }, { groupMembers: fillersOnly(3) })
		assert.equal(signal.rotateCalls.length, 1, 'no phantom rotation once the baseline is rebuilt')
	} finally {
		service.dispose()
	}
})

test('item 353 control: an ordinary departure without churn still rotates exactly once', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const service = new MessagesService(port, new TypedBus(), { sleep: () => Promise.resolve() })
	service.start()
	try {
		const a = jid('628300001', 0)
		const b = jid('628300002', 0)
		await service.send(GROUP, { text: 'satu' }, { groupMembers: [a, b] })
		assert.equal(signal.rotateCalls.length, 0)
		await service.send(GROUP, { text: 'dua' }, { groupMembers: [a] })
		assert.deepEqual(signal.rotateCalls, [GROUP])
		await service.send(GROUP, { text: 'tiga' }, { groupMembers: [a] })
		assert.equal(signal.rotateCalls.length, 1)
	} finally {
		service.dispose()
	}
})
