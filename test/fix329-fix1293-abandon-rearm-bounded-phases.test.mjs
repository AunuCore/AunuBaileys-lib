// fix1293 (HB-981 addendum 7): the abandon-lock
// re-arm note covered only the multi-device fan-out
// encrypt — a hanging single-device encrypt, group
// encrypt, or frame handoff ran its bounded phase
// (signalCall bound 30x the lock timeout, handoff
// bound 1x) while the abandon horizon (10x) fired
// underneath it, abandoning a live send's lock and
// letting the next send overtake its frame. Every
// bounded phase inside the lock now holds the note.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))

class FakeSignal {
	constructor(mode) {
		this.mode = mode
		this.encryptCalls = 0
		this.groupEncryptCalls = 0
		this.releaseHang = undefined
	}
	async encryptForPeer(_peerId, plaintext) {
		this.encryptCalls += 1
		if (this.mode === 'hang-first' && this.encryptCalls === 1) {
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
		this.groupEncryptCalls += 1
		if (this.mode === 'hang-group' && this.groupEncryptCalls === 1) {
			await new Promise((resolve) => {
				this.releaseHang = resolve
			})
		}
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
		if (this.hangTracked && this.trackedCalls === 1) {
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

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i += 1) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

test('fix1293: a hanging single-device encrypt re-arms the abandon horizon', async () => {
	const signal = new FakeSignal('hang-first')
	const { port, bus, service } = makeService(signal)
	const abandoned = []
	bus.on('messages.lock-abandoned', (e) => abandoned.push(e))
	try {
		const first = service.send(PEER, { text: 'pertama' }, { messageId: 'F1293-1' }).then(() => 'resolved', (e) => codeOf(e))
		await waitFor(() => signal.encryptCalls > 0, 'the encrypt to start')
		await sleep(1100) // abandon horizon 800ms; the encrypt's own bound is 2400ms
		assert.equal(abandoned.length, 0, 'the live encrypt must hold the lock past the abandon horizon')
		// a second send past the horizon must not overtake:
		// the lock is still held, so its frame cannot leave
		// first (its caller takes the HB-562 lock-timeout
		// verdict while the first send runs on)
		const second = service.send(PEER, { text: 'kedua' }, { messageId: 'F1293-2' }).then(() => 'resolved', (e) => codeOf(e))
		await sleep(200)
		assert.deepEqual(port.framesTo(PEER), [], 'the second send waits behind the held lock')
		signal.releaseHang()
		// the first caller already took the hold-bound
		// verdict (HB-562); its send still commits as the
		// late success under the pinned id
		assert.equal(await first, 'messages/lock-timeout')
		await second
		await waitFor(() => port.framesTo(PEER).length >= 1, 'the first frame to land')
		assert.deepEqual(
			port.framesTo(PEER).map((n) => n.attrs.id),
			['F1293-1'],
			'the first frame lands first, never overtaken'
		)
		// the host retries the timed-out second send; it
		// now frames behind the first
		assert.equal(await service.send(PEER, { text: 'kedua' }, { messageId: 'F1293-2' }).then(() => 'resolved', (e) => codeOf(e)), 'resolved')
		assert.deepEqual(
			port.framesTo(PEER).map((n) => n.attrs.id),
			['F1293-1', 'F1293-2'],
			'frames keep send order'
		)
	} finally {
		signal.releaseHang?.()
		service.dispose()
	}
})

test('fix1293: a hanging group encrypt re-arms the abandon horizon', async () => {
	const signal = new FakeSignal('hang-group')
	const { port, bus, service } = makeService(signal)
	const abandoned = []
	bus.on('messages.lock-abandoned', (e) => abandoned.push(e))
	try {
		const first = service.send(GROUP, { text: 'grup pertama' }, { messageId: 'F1293G-1', groupMembers: [PEER] }).then(() => 'resolved', (e) => codeOf(e))
		await waitFor(() => signal.groupEncryptCalls > 0, 'the group encrypt to start')
		await sleep(1100)
		assert.equal(abandoned.length, 0, 'the live group encrypt must hold the lock past the abandon horizon')
		signal.releaseHang()
		// HB-562: the caller took the hold-bound verdict;
		// the send still lands its frame as late success
		assert.equal(await first, 'messages/lock-timeout')
		await waitFor(() => port.framesTo(GROUP).length >= 1, 'the group frame to land')
		assert.deepEqual(port.framesTo(GROUP).map((n) => n.attrs.id), ['F1293G-1'])
	} finally {
		signal.releaseHang?.()
		service.dispose()
	}
})

test('fix1293: a hanging frame handoff re-arms the abandon horizon', async () => {
	const signal = new FakeSignal('ok')
	const { port, bus, service } = makeService(signal)
	port.hangTracked = true
	const abandoned = []
	bus.on('messages.lock-abandoned', (e) => abandoned.push(e))
	try {
		const first = service.send(PEER, { text: 'pertama' }, { messageId: 'F1293H-1' }).then(() => 'resolved', (e) => codeOf(e))
		await waitFor(() => port.trackedCalls > 0, 'the handoff to start')
		await sleep(1100)
		assert.equal(abandoned.length, 0, 'the live handoff must hold the lock past the abandon horizon')
		port.releaseTracked()
		await first // settles by the handoff bound either way; the abandon verdict above is the discriminator
		await waitFor(() => port.framesTo(PEER).length >= 1, 'the frame to land')
		// the handoff bound expired before the release, so
		// the retry re-framed the same pinned id (the
		// mayStillDeliver duplicate the bound warns of);
		// every frame is this send's, none overtook it
		assert.ok(port.framesTo(PEER).every((n) => n.attrs.id === 'F1293H-1'))
	} finally {
		port.releaseTracked?.()
		service.dispose()
	}
})
