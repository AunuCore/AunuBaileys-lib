// HB-1004 addendum 223 regression tests (receive surface):
// `typeof fn === 'function'` verdicts at the MessagesService
// constructor accepted revoked callable proxies, and the
// `.bind` pinning the snapshot then threw a raw TypeError out
// of the public constructor instead of the structured
// 'messages/invalid-input' refusal a non-function draws. The
// verdicts probe liveness now (a live function answers
// getPrototypeOf; a revoked one throws).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'

const revokedCallable = () => {
	const { proxy, revoke } = Proxy.revocable(function () {}, {})
	revoke()
	return proxy
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
	}

	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle() {}

	async processGroupDistribution() {}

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

	async resetPeer() {}

	async decryptFromPeer() {
		return this.plaintext
	}

	async decryptFromGroup() {
		return this.plaintext
	}
}

class FakePort {
	constructor() {
		this.signal = new StubSignal()
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(node) {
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
}

const assertInvalidInput = (fn, label) => {
	assert.throws(
		fn,
		(err) => {
			assert.ok(err instanceof KernelError, `${label}: expected a structured KernelError, got ${err}`)
			assert.equal(err.code, 'messages/invalid-input', label)
			return true
		},
		label
	)
}

test('HB-1004 add.223: a revoked port.onNode refuses structured at construction', () => {
	const port = new FakePort()
	port.onNode = revokedCallable()
	assertInvalidInput(() => new MessagesService(port, new TypedBus()), 'revoked port.onNode')
})

test('HB-1004 add.223: a revoked bus.on refuses structured at construction', () => {
	const bus = new TypedBus()
	bus.on = revokedCallable()
	assertInvalidInput(() => new MessagesService(new FakePort(), bus), 'revoked bus.on')
})

test('HB-1004 add.223: a revoked signal.decryptFromPeer refuses structured at construction', () => {
	const port = new FakePort()
	port.signal.decryptFromPeer = revokedCallable()
	assertInvalidInput(() => new MessagesService(port, new TypedBus()), 'revoked signal.decryptFromPeer')
})

test('HB-1004 add.223: a revoked store.upsert refuses structured at construction', () => {
	const store = { upsert: revokedCallable(), get: () => undefined }
	assertInvalidInput(() => new MessagesService(new FakePort(), new TypedBus(), { store }), 'revoked store.upsert')
})

test('HB-1004 add.223 control: a non-function draws the same refusal and a healthy service still receives', async () => {
	const badPort = new FakePort()
	badPort.onNode = 42
	assertInvalidInput(() => new MessagesService(badPort, new TypedBus()), 'non-function port.onNode')

	const port = new FakePort()
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', (e) => upserts.push(e))
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	port.inject({
		tag: 'message',
		attrs: { from: '628222@s.whatsapp.net', id: 'OK-1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
	})
	for (let i = 0; i < 200 && upserts.length === 0; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	assert.equal(upserts.length, 1, 'the healthy service commits')
	service.dispose()
})
