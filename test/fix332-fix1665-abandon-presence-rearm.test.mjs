// fix332-fix1665-abandon-presence-rearm — HB-981
// addendum 10 (batch 3.0.32 item 97): the abandon
// watchdog re-armed only on progress transitions (or
// a group distribution in flight) — a lone-device
// encrypt phase running to signalCall's 30-bound
// ceiling transitions only at its start and end
// notes, so window 1 re-armed on the start note and
// window 2 abandoned the lock at 20 bounds while the
// encrypt was still legitimately running: the next
// send's frame left first. A noted phase in flight
// now holds the lock for its own bounded span
// (presence re-arms, capped); a handoff bound
// expiring inside a window still cancels the credit,
// so a never-settling transport abandons on
// schedule.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 600; i++) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

class FakeSignal {
	constructor() {
		this.encryptCalls = 0
		this.firstEncryptMs = 0
	}
	async encryptForPeer(_peerId, plaintext) {
		this.encryptCalls += 1
		if (this.encryptCalls === 1 && this.firstEncryptMs > 0) {
			await sleep(this.firstEncryptMs)
		}
		return { kind: 'pkmsg', body: plaintext }
	}
	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}
	async processPeerBundle() {}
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
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1]), keyId: 1 }
	}
	async processGroupDistribution() {}
	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}
	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
	async resetPeer() {}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.hangTracked = false
		this.trackedCalls = 0
		this.releaseTracked = undefined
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
		throw new Error('query not used')
	}
	async sendNode(node) {
		this.sent.push(node)
	}
	async sendNodeTracked(node) {
		this.trackedCalls += 1
		if (this.hangTracked) {
			await new Promise((resolve) => {
				this.releaseTracked = resolve
			})
		}
		this.sent.push(node)
	}
	framesTo(jid) {
		return this.sent.filter((n) => n.tag === 'message' && n.attrs.to === jid)
	}
}

const makeService = (signal) => {
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {}, lockTimeoutMs: 80 })
	service.start()
	return { port, bus, service }
}

test('a 25-bound lone-device encrypt holds the lock through its second window', async () => {
	// lockTimeoutMs 80: abandon horizon 800ms,
	// signalCall bound 2400ms. The encrypt runs
	// 2000ms: window 1 (800ms) re-arms on the start
	// note; window 2 (1600ms) has no transition — the
	// presence credit must hold the lock there.
	const signal = new FakeSignal()
	signal.firstEncryptMs = 2000
	const { port, bus, service } = makeService(signal)
	const abandoned = []
	bus.on('messages.lock-abandoned', (e) => abandoned.push(e))
	try {
		const first = service.send(PEER, { text: 'pertama' }, { messageId: 'F1665-1' }).then(() => 'resolved', (e) => codeOf(e))
		await waitFor(() => signal.encryptCalls > 0, 'the encrypt to start')
		await sleep(1750)
		assert.equal(abandoned.length, 0, 'the live encrypt holds the lock past the second window')

		// A second send issued now must not overtake:
		// the lock is still held by the first send.
		const second = service.send(PEER, { text: 'kedua' }, { messageId: 'F1665-2' }).then(() => 'resolved', (e) => codeOf(e))
		await sleep(150)
		assert.deepEqual(port.framesTo(PEER), [], 'no frame overtakes the in-flight encrypt')

		assert.equal(await first, 'messages/lock-timeout', 'the first caller took the HB-562 hold verdict')
		await second
		await waitFor(() => port.framesTo(PEER).length >= 1, 'the first frame to land')
		assert.deepEqual(
			port.framesTo(PEER).map((n) => n.attrs.id),
			['F1665-1'],
			'the first frame lands first'
		)
		assert.equal(await service.send(PEER, { text: 'kedua' }, { messageId: 'F1665-2' }).then(() => 'resolved', (e) => codeOf(e)), 'resolved')
		assert.deepEqual(
			port.framesTo(PEER).map((n) => n.attrs.id),
			['F1665-1', 'F1665-2'],
			'frames keep send order'
		)
	} finally {
		service.dispose()
	}
})

test('control: a never-settling handoff still abandons at the horizon past its expiry', async () => {
	const signal = new FakeSignal()
	const { port, bus, service } = makeService(signal)
	port.hangTracked = true
	const abandoned = []
	bus.on('messages.lock-abandoned', (e) => abandoned.push(e))
	try {
		const first = service.send(PEER, { text: 'pertama' }, { messageId: 'F1665H-1' }).then(() => 'resolved', (e) => codeOf(e))
		await waitFor(() => port.trackedCalls > 0, 'the handoff to start')
		// The handoff bound (1x) expires into the retry
		// loop; its expiry cancels presence credit, so
		// the abandon fires at the first horizon (800ms)
		// instead of riding presence windows.
		await waitFor(() => abandoned.length === 1, 'the lock abandonment')
		port.releaseTracked()
		await first
	} finally {
		port.releaseTracked?.()
		service.dispose()
	}
})
