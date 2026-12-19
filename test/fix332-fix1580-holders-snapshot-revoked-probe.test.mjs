// fix332-fix1580 — batch 3.0.32 item 12 (HB-1004 addendum 369,
// run-3072): validatedHoldersSnapshot probed Array.isArray bare at
// its head and at its list helper's head, so a revoked-proxy
// snapshot (or holders list) threw a raw TypeError out of send()
// instead of the structured invalid-holders-snapshot verdict. The
// probes are guarded now. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'

class StubSignal {
	constructor() {
		this.holdersAnswer = undefined
	}
	resetPeer() {}
	async encryptForPeer(peerId, plaintext) { return { kind: 'pkmsg', body: plaintext } }
	async decryptFromPeer() { return buildOutgoing({ text: 'balasan' }).protoBytes }
	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}
	async createGroupSession() { return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 } }
	async processGroupDistribution() {}
	async encryptForGroup(groupId, plaintext) { return plaintext }
	async decryptFromGroup() { return buildOutgoing({ text: 'grup' }).protoBytes }
	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() { return 4242 }
	async loadGroupSenderKeyHolders() { return this.holdersAnswer }
	async saveGroupSenderKeyHolders() {}
}

class FakePort {
	constructor(meJid) {
		this.signal = new StubSignal()
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
	}
	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) { set = new Set(); this.handlers.set(tag, set) }
		set.add(handler)
		return () => set.delete(handler)
	}
	state() { return 'registered' }
	creds() { return this.meJid ? { me: { id: this.meJid } } : undefined }
	async query() { throw new Error('query is not used by this test') }
	async sendNode(node) { this.sent.push(node) }
	async sendNodeTracked(node) { this.sent.push(node) }
}

const makeService = () => {
	const port = new FakePort(SELF)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		groupParticipants: async () => [B_JID]
	})
	service.start()
	return { port, service }
}

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const groupSend = (service) => service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })

const assertInvalidSnapshot = async (promise) => {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof KernelError, `structured verdict, got ${err?.constructor?.name}`)
		assert.equal(err.code, 'messages/invalid-holders-snapshot')
		return true
	})
}

test('fix1580: a revoked holders list takes the structured snapshot verdict', async () => {
	const { port, service } = makeService()
	port.signal.holdersAnswer = { keyId: 1, holders: revoked([]) }
	await assertInvalidSnapshot(groupSend(service))
	service.dispose()
})

test('fix1580: a revoked snapshot object takes a structured verdict, never raw', async () => {
	// The async provider's promise assimilation reads `then`
	// on the revoked answer before the validator runs, so
	// this facet lands on the load path's structured
	// store-failed verdict (the run-3072 probe's observed
	// object facet) — structured either way, never the raw
	// TypeError the bare head probe used to leak.
	const { port, service } = makeService()
	port.signal.holdersAnswer = revoked({})
	await assert.rejects(groupSend(service), (err) => {
		assert.ok(err instanceof KernelError, `structured verdict, got ${err?.constructor?.name}`)
		assert.ok(
			err.code === 'messages/invalid-holders-snapshot' || err.code === 'signal/store-failed',
			`unexpected code ${err.code}`
		)
		return true
	})
	service.dispose()
})

test('fix1580 control: a plainly malformed holders shape takes the same verdict', async () => {
	const { port, service } = makeService()
	port.signal.holdersAnswer = { keyId: 1, holders: 'x' }
	await assertInvalidSnapshot(groupSend(service))
	service.dispose()
})

test('fix1580 control: a healthy snapshot still sends', async () => {
	const { port, service } = makeService()
	port.signal.holdersAnswer = { keyId: 1, holders: [] }
	await groupSend(service)
	service.dispose()
})
