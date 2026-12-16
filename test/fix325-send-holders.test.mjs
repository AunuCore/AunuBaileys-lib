// fix325-send-holders.test.mjs — batch 3.0.25 SEND
// regressions: HB-1044 addendum 9 (a transient holder-load
// failure fails closed instead of treating the group as
// new), HB-1044 addendum 10 (holder persist/load bounded),
// HB-1043 addendum 8 (send-path store awaits bounded; a
// failed commit leaves the duplicate-guard fallback).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'
const instantSleep = async () => {}

const within = async (promise, ms) =>
	Promise.race([
		promise.then(
			(value) => ({ settled: true, value }),
			(error) => ({ settled: true, error })
		),
		new Promise((resolve) => setTimeout(() => resolve({ settled: false }), ms))
	])

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
		this.loadHolders = async () => undefined
		this.saveHolders = async () => {}
		this.savedSnapshots = []
	}
	async encryptForPeer(_peerId, protoBytes) {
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
	async loadGroupSenderKeyHolders(groupId) {
		return this.loadHolders(groupId)
	}
	async saveGroupSenderKeyHolders(groupId, snapshot) {
		this.savedSnapshots.push(snapshot)
		return this.saveHolders(groupId, snapshot)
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
		return { me: { id: ME } }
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
	const service = new MessagesService(port, new TypedBus(), { store, sleep: instantSleep, lockTimeoutMs: 60, ...extraOptions })
	service.start()
	return { signal, port, service }
}

test('HB-1044 addendum 9: a transient holder-load failure fails the group send closed', async () => {
	const rig = makeRig()
	rig.signal.loadHolders = async () => {
		throw new Error('store unavailable')
	}
	const outcome = await within(rig.service.send(GROUP, { text: 'x' }, { messageId: 'F325-H1', groupMembers: [B] }), 3000)
	assert.equal(outcome.settled, true, 'the send settles')
	assert.equal(outcome.error?.code, 'signal/store-failed', 'the transient store failure is the verdict')
	assert.equal(rig.port.messages().filter((n) => n.attrs.to === GROUP).length, 0, 'no group frame leaves under an unknown baseline')
	rig.service.dispose()
})

test('HB-1044 addendum 10: a holder save that never settles is bounded and the chain advances', async () => {
	const rig = makeRig()
	rig.signal.saveHolders = () => new Promise(() => {})
	const outcome = await within(rig.service.send(GROUP, { text: 'x' }, { messageId: 'F325-H2', groupMembers: [B] }), 3000)
	assert.equal(outcome.settled, true, 'the send settles instead of hanging on the save')
	assert.equal(typeof outcome.error?.code, 'string', 'a structured verdict')
	// The persist chain advances on the timeout verdict: a
	// second send attempts its own save instead of queueing
	// behind the abandoned one forever.
	const second = await within(rig.service.send(GROUP, { text: 'y' }, { messageId: 'F325-H2b', groupMembers: [B] }), 3000)
	assert.equal(second.settled, true, 'the second send settles too')
	assert.equal(rig.signal.savedSnapshots.length, 2, 'the second save was attempted — the chain advanced')
	rig.service.dispose()
})

test('HB-1044 addendum 10: a holder load that never settles is bounded and retried, never read as new', async () => {
	const rig = makeRig()
	let loads = 0
	rig.signal.loadHolders = () => {
		loads += 1
		return new Promise(() => {})
	}
	const outcome = await within(rig.service.send(GROUP, { text: 'x' }, { messageId: 'F325-H3', groupMembers: [B] }), 3000)
	assert.equal(outcome.settled, true, 'the send settles instead of hanging on the load')
	assert.equal(typeof outcome.error?.code, 'string', 'a structured verdict')
	assert.equal(rig.port.messages().filter((n) => n.attrs.to === GROUP).length, 0, 'no frame under an unknown baseline')
	const second = await within(rig.service.send(GROUP, { text: 'y' }, { messageId: 'F325-H3b', groupMembers: [B] }), 3000)
	assert.equal(second.settled, true, 'the second send settles')
	assert.ok(loads >= 2, 'the load is retried instead of the group reading as new')
	assert.equal(rig.port.messages().filter((n) => n.attrs.to === GROUP).length, 0, 'still no frame')
	rig.service.dispose()
})

test('HB-1043 addendum 8: a store lookup that never settles is bounded on the send path', async () => {
	const hangingStore = {
		upsert() {},
		get() {
			return new Promise(() => {})
		},
		getInbound() {
			return undefined
		}
	}
	const rig = makeRig({}, hangingStore)
	const outcome = await within(rig.service.send(PEER, { text: 'x' }, { messageId: 'F325-H4' }), 3000)
	assert.equal(outcome.settled, true, 'the send settles instead of hanging on the lookup')
	assert.equal(typeof outcome.error?.code, 'string', 'a structured verdict')
	assert.equal(rig.port.messages().length, 0, 'no frame leaves')
	rig.service.dispose()
})

test('HB-1043 addendum 8: a failed commit refuses a different-content resend under the same id', async () => {
	const failingCommitStore = {
		upsert() {
			throw new Error('store unavailable')
		},
		get() {
			return undefined
		},
		getInbound() {
			return undefined
		}
	}
	const rig = makeRig({}, failingCommitStore)
	const first = await within(rig.service.send(PEER, { text: 'first' }, { messageId: 'F325-H5' }), 3000)
	assert.equal(first.settled, true, 'the first send settles')
	// The frame was delivered, so the commit failure
	// resolves with the commit-failed verdict (HB-700) —
	// but the record never landed.
	assert.equal(first.error, undefined, 'the delivered send resolves')
	assert.equal(rig.port.messages().length, 1, 'the first frame left')
	const second = await within(rig.service.send(PEER, { text: 'DIFFERENT' }, { messageId: 'F325-H5' }), 3000)
	assert.equal(second.settled, true, 'the resend settles')
	assert.equal(typeof second.error?.code, 'string', 'the resend is refused')
	assert.equal(rig.port.messages().length, 1, 'no duplicate frame leaves under the same id')
	rig.service.dispose()
})

test('HB-1043 addendum 8: a commit that never settles is bounded', async () => {
	const hangingCommitStore = {
		upsert() {
			return new Promise(() => {})
		},
		get() {
			return undefined
		},
		getInbound() {
			return undefined
		}
	}
	const rig = makeRig({}, hangingCommitStore)
	const outcome = await within(rig.service.send(PEER, { text: 'x' }, { messageId: 'F325-H6' }), 3000)
	assert.equal(outcome.settled, true, 'the send settles instead of hanging on the commit')
	assert.equal(typeof outcome.error?.code, 'string', 'a structured verdict')
	rig.service.dispose()
})
