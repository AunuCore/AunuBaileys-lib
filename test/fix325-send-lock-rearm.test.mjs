// fix325-send-lock-rearm.test.mjs — batch 3.0.25 SEND
// regression: HB-556 addendum 6 (rearmHold re-armed the
// timer but returned the original expired promise). The
// hold timer runs on the real clock while the multi-form
// acquisition wait is computed from the injected host
// clock — a host clock stepping backwards lets the wait
// outlive the first form's hold, so expired is already
// rejected at rearm and the aggregate lock refuses a
// send whose frame then leaves anyway. rearmHold must
// issue a fresh expired promise. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const instantSleep = async () => {}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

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

const settlement = async (promise, ms) =>
	Promise.race([
		promise.then(
			() => 'fulfilled',
			(error) => `rejected:${error.code}`
		),
		delay(ms).then(() => 'pending')
	])

test('HB-556 addendum 6: rearmHold issues a fresh expired promise after the watchdog fired', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const service = new MessagesService(port, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: instantSleep,
		lockTimeoutMs: 40
	})
	service.start()
	const handle = await service.acquireLock(PEER, 1000)
	// Let the hold watchdog fire: the original expired
	// promise is now permanently rejected — the state a
	// backwards host clock leaves a multi-form send in.
	await delay(70)
	assert.equal(await settlement(handle.expired, 10), 'rejected:messages/lock-timeout', 'the watchdog fired')
	handle.rearmHold()
	assert.equal(await settlement(handle.expired, 15), 'pending', 'the renewed hold exposes a fresh pending expiry')
	assert.equal(await settlement(handle.expired, 200), 'rejected:messages/lock-timeout', 'the renewed bound still expires')
	handle.release()
	service.dispose()
})

test('HB-556 addendum 6 control: a send inside its hold bound still completes', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const service = new MessagesService(port, new TypedBus(), {
		store: new MemoryMessageStore(),
		sleep: instantSleep,
		lockTimeoutMs: 5000
	})
	service.start()
	const sent = await service.send(PEER, { text: 'x' }, { messageId: 'F325-L9' })
	assert.ok(sent.id)
	service.dispose()
})
