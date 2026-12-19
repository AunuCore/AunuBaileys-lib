// fix332-fix1662-retry-chain-key-user-filter —
// HB-885 addendum 15 (batch 3.0.32 item 94):
// retryChainKeyOf took a group receipt's participant
// verbatim as the chain member, while the handler
// picks the requester as the first candidate that is
// a user address (HB-688 addendum 3) — a non-user
// participant ('628999@g.us') keyed the chain '628999'
// for a receipt the handler processed as member
// `from`, splitting one member's receipts across two
// chains whose charge/restore pairs then raced. The
// chain key now mirrors the handler's filter.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628999@s.whatsapp.net'
const MEMBER_JID = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
	}
	sendNode(node) {
		this.sent.push(node)
	}
	async sendNodeTracked(node) {
		this.sent.push(node)
	}
	async query() {
		throw new Error('query is not used by these tests')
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
		return { me: { id: ME_JID } }
	}
	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	to(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

class StubSignal {
	constructor() {
		this.encryptCalls = 0
		this.gate = undefined
		this.releaseGate = undefined
		this.gateReleased = false
		this.callLog = []
	}
	armGate() {
		this.gate = new Promise((resolve) => {
			this.releaseGate = () => {
				this.gateReleased = true
				resolve()
			}
		})
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa]), keyId: 100 }
	}
	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}
	async encryptForPeer(peerId, protoBytes) {
		this.encryptCalls += 1
		this.callLog.push({ peerId, gateReleased: this.gateReleased })
		if (this.gate !== undefined) {
			const gate = this.gate
			this.gate = undefined
			await gate
		}
		return { kind: 'msg', body: protoBytes }
	}
	async processPeerBundle() {}
	async decryptFromGroup() {
		throw new Error('not used')
	}
	async decryptFromPeer() {
		throw new Error('not used')
	}
	async processGroupDistribution() {}
	async resetPeer() {}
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
}

test('a non-user participant keys the same chain as the member the handler serves', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {}, lockTimeoutMs: 5000 })
	service.start()
	try {
		const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [MEMBER_JID] })
		assert.equal(signal.encryptCalls, 1, 'setup: one distribution encrypt')

		// Receipt A names a non-user participant; the
		// handler serves MEMBER_JID (the `from`). Its
		// distribution encrypt gates.
		signal.armGate()
		port.inject({ tag: 'receipt', attrs: { from: MEMBER_JID, to: GROUP, id: sent.id, type: 'retry', participant: '628999@g.us' } })
		await waitFor(() => signal.encryptCalls === 2, 'receipt A distribution started')

		// Receipt B is the same member's plain form. On
		// one chain it waits behind A; on a split chain
		// its distribution starts concurrently.
		port.inject({ tag: 'receipt', attrs: { from: MEMBER_JID, to: GROUP, id: sent.id, type: 'retry', participant: MEMBER_JID } })
		await sleep(200)
		assert.equal(signal.encryptCalls, 2, 'receipt B waits on the same chain as receipt A')

		signal.releaseGate()
		await waitFor(() => port.to(MEMBER_JID).length === 3, 'both receipts answered in order')
		assert.equal(signal.callLog[2].gateReleased, true, 'receipt B distribution started only after receipt A settled')
	} finally {
		signal.releaseGate?.()
		service.dispose()
	}
})

test('control: a valid user participant still keys its own chain', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {}, lockTimeoutMs: 5000 })
	service.start()
	try {
		const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [MEMBER_JID] })
		port.inject({ tag: 'receipt', attrs: { from: GROUP, to: ME_JID, id: sent.id, type: 'retry', participant: MEMBER_JID } })
		await waitFor(() => port.to(MEMBER_JID).length === 2, 'the distribution re-supply frame')
	} finally {
		service.dispose()
	}
})
