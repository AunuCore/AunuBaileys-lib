// fix1294 (HB-1056 addendum 4): a bundle-fetch iq
// error's stanza code was dropped at the failure
// record, so the send-budget classification saw only
// 'iq/error' and treated a transient 503 exactly like
// a permanent 404 — one attempt, no retry, dead
// letter. The stanza code now rides the failure
// record, and 5xx/408/429 iq errors (plus malformed
// iq responses) retry inside the send budget.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))
const settle = (p) => p.then(() => 'resolved', (e) => `rejected:${codeOf(e)}`)

class FakeSignal {
	async encryptForPeer() {
		throw new SignalError('encrypt-failed', 'No session record for peer')
	}
	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}
	async processPeerBundle() {}
	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1]), keyId: 1 }
	}
	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1]), keyId: 2 }
	}
	async processGroupDistribution() {}
	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}
	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
	async identityKeyPair() {
		const o = new Uint8Array(33)
		o[0] = 5
		o.fill(12, 1)
		return { publicKey: o, privateKey: new Uint8Array(32).fill(13) }
	}
	async registrationId() {
		return 4242
	}
	async resetPeer() {}
}

class FakePort {
	constructor(signal, queryImpl) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.queryImpl = queryImpl
		this.queryCalls = 0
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
	async query(node, timeoutMs) {
		this.queryCalls += 1
		return this.queryImpl(node, timeoutMs)
	}
	async sendNode(node) {
		this.sent.push(node)
	}
	async sendNodeTracked(node) {
		this.sent.push(node)
	}
}

const iqError = (code) => async () => ({
	tag: 'iq',
	attrs: { type: 'error', id: 'q1' },
	content: [{ tag: 'error', attrs: { code: String(code), text: 'x' }, content: [] }]
})

const makeRig = (queryImpl) => {
	let sleeps = 0
	const port = new FakePort(new FakeSignal(), queryImpl)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, {
		store: new MemoryMessageStore(),
		sleep: async () => {
			sleeps += 1
		}
	})
	service.start()
	return { port, service, sleeps: () => sleeps }
}

test('fix1294: a 503 bundle-fetch iq error retries inside the send budget', async () => {
	const rig = makeRig(iqError(503))
	try {
		await settle(rig.service.send(PEER, { text: 'halo' }))
		assert.ok(rig.sleeps() >= 1, `a transient 503 must back off and retry, saw ${rig.sleeps()} sleeps`)
		assert.ok(rig.port.queryCalls >= 2, `the fetch must be re-issued inside the budget, saw ${rig.port.queryCalls} queries`)
	} finally {
		rig.service.dispose()
	}
})

test('fix1294: a 429 bundle-fetch iq error is transient too', async () => {
	const rig = makeRig(iqError(429))
	try {
		await settle(rig.service.send(PEER, { text: 'halo' }))
		assert.ok(rig.sleeps() >= 1)
		assert.ok(rig.port.queryCalls >= 2)
	} finally {
		rig.service.dispose()
	}
})

test('fix1294: a 404 bundle-fetch iq error stays permanent (control)', async () => {
	const rig = makeRig(iqError(404))
	try {
		const verdict = await settle(rig.service.send(PEER, { text: 'halo' }))
		assert.equal(rig.sleeps(), 0, 'a permanent 404 earns no retry')
		assert.equal(rig.port.queryCalls, 1)
		assert.match(verdict, /rejected:/)
	} finally {
		rig.service.dispose()
	}
})

test('fix1294: a transport failure stays transient (control)', async () => {
	const rig = makeRig(async () => {
		throw new TransportError('iq-timeout', 'iq timed out')
	})
	try {
		await settle(rig.service.send(PEER, { text: 'halo' }))
		assert.ok(rig.sleeps() >= 1)
	} finally {
		rig.service.dispose()
	}
})
