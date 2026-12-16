// fix325-coord10-fanout-abandon-rearm.test.mjs —
// batch 3.0.25 COORD10 item 356 (HB-981 addendum 5).
//
// The lock-abandon watchdog re-armed its horizon only while
// a group distribution was in flight. A 1:1 fan-out encrypt
// hanging past the horizon lost its chat lock mid-encrypt:
// the next send to the chat acquired the lock and its frame
// left first, reversing per-chat order. The fan-out encrypt
// phase is now lock-holding work the watchdog re-arms for,
// exactly like a distribution.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const PEER_D1 = '628111:1@s.whatsapp.net'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

// The first encrypt hangs until released; later encrypts
// answer at once. lockTimeoutMs 80 makes the abandon
// horizon 800 ms and the signal-call bound 2400 ms, so the
// hang outlives the horizon without tripping the call bound.
class HangFirstEncryptSignal {
	constructor() {
		this.encryptCalls = 0
		this.releaseHang = undefined
	}

	async encryptForPeer(peerId, plaintext) {
		this.encryptCalls += 1
		if (this.encryptCalls === 1) {
			await new Promise((resolve) => {
				this.releaseHang = resolve
			})
		}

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
		return { distributionMessage: new Uint8Array([1]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1]), keyId: 2 }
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

	framesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

test('item 356 / HB-981 add. 5: a hanging fan-out encrypt re-arms the abandon horizon', async () => {
	const signal = new HangFirstEncryptSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const abandoned = []
	bus.on('messages.lock-abandoned', (e) => abandoned.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep, lockTimeoutMs: 80 })
	service.start()
	try {
		service.noteDevices(PEER, [PEER, PEER_D1])
		// The first send's caller is rejected at the lock
		// bound (HB-562); the send itself stays in flight
		// inside the fan-out encrypt.
		const first = service.send(PEER, { text: 'pertama' }, { messageId: 'REARM-1' }).then(
			() => 'resolved',
			(err) => err.code
		)
		await waitFor(() => signal.encryptCalls === 1, 'the fan-out encrypt starts')
		assert.equal(await first, 'messages/lock-timeout', 'the stuck caller is rejected at the lock bound')

		// Past the 800 ms abandon horizon the lock must still
		// be held: the fan-out encrypt is running, so the
		// watchdog re-armed instead of abandoning.
		await sleep(1000)
		assert.equal(abandoned.length, 0, 'no abandon while the fan-out encrypt runs')
		const second = service.send(PEER, { text: 'kedua' }, { messageId: 'REARM-2' }).then(
			() => 'resolved',
			(err) => err.code
		)
		assert.equal(await second, 'messages/lock-timeout', 'the second send cannot start over the hanging encrypt')
		assert.equal(signal.encryptCalls, 1, 'serialisation held: the second send never encrypted')
		assert.equal(port.framesTo(PEER).length, 0, 'no frame left out of order')

		// Release the hang: the first send completes under
		// its lock and its frame leaves; the chat then
		// accepts sends again, in order.
		signal.releaseHang()
		await waitFor(() => port.framesTo(PEER).length === 1, 'the first frame leaves after release')
		assert.equal(port.framesTo(PEER)[0].attrs.id, 'REARM-1')
		assert.equal(abandoned.length, 0, 'the lock was never abandoned')
		const third = await service.send(PEER, { text: 'ketiga' }, { messageId: 'REARM-3' })
		assert.equal(third.id, 'REARM-3')
		assert.deepEqual(
			port.framesTo(PEER).map((node) => node.attrs.id),
			['REARM-1', 'REARM-3'],
			'per-chat frame order is preserved'
		)
	} finally {
		signal.releaseHang?.()
		service.dispose()
	}
})
