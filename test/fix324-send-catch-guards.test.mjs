// fix324-send-catch-guards.test.mjs — HB-1004 addendum 245
// regression (batch 3.0.24 SEND): send-path catch blocks
// classified caught values with a direct instanceof, so a
// hostile thrown value (a revoked proxy, a throwing
// prototype chain) made the catch itself throw raw and the
// structured verdict the catch existed to produce never
// ran. Catches now classify through the guarded
// isKernelErrorValue. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const instantSleep = async () => {}

const revoked = (target = {}) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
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
}

test('HB-1004 addendum 245: a hostile thrown value in the queue wait classifies structurally', async () => {
	// The pacing sleep throws a revoked value on the second
	// send's wait: the pump catch must classify it through
	// the guarded probe, not a raw instanceof.
	let nowMs = 0
	const queue = new SendQueue(async () => 'ok', {
		perChatDelayMs: 5000,
		now: () => nowMs,
		sleep: async () => {
			throw revoked()
		}
	})
	assert.equal(await queue.send(PEER, { text: 'first' }), 'ok')
	await assert.rejects(queue.send(PEER, { text: 'second' }), (error) => error.code === 'runtime/send-queue-wait-failed')
	queue.dispose()

	// A structured KernelError thrown by the wait keeps its code.
	const queue2 = new SendQueue(async () => 'ok', {
		perChatDelayMs: 5000,
		now: () => nowMs,
		sleep: async () => {
			throw new KernelError('runtime/send-queue-wait-failed', 'host sleep refused')
		}
	})
	assert.equal(await queue2.send(PEER, { text: 'first' }), 'ok')
	await assert.rejects(queue2.send(PEER, { text: 'second' }), (error) => error.code === 'runtime/send-queue-wait-failed')
	queue2.dispose()
})

test('HB-1004 addendum 245: a hostile content getter refuses structurally, never raw', async () => {
	const port = new FakePort(new StubSignal())
	const service = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	const hostile = {}
	Object.defineProperty(hostile, 'text', {
		get() {
			throw revoked()
		},
		enumerable: true
	})
	await assert.rejects(service.send(PEER, hostile), (error) => typeof error.code === 'string' && error.code.length > 0)
	assert.equal(port.sent.filter((n) => n.tag === 'message').length, 0, 'no frame left')
	service.dispose()
})

test('HB-1004 addendum 245: a hostile store failure during send stays structured', async () => {
	const hostileStore = {
		upsert() {
			throw revoked()
		},
		get() {
			return undefined
		},
		getInbound() {
			return undefined
		}
	}
	const port = new FakePort(new StubSignal())
	const service = new MessagesService(port, new TypedBus(), { store: hostileStore, sleep: instantSleep })
	service.start()
	// The store failure is a non-fatal persistence fault or a
	// structured refusal — either way nothing raw escapes.
	try {
		await service.send(PEER, { text: 'halo' }, { messageId: 'F324-C1' })
	} catch (error) {
		assert.equal(typeof error.code, 'string', 'a refusal carries a structured code')
	}
	service.dispose()
})
