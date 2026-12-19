// fix332-fix1661-retry-lookup-scan-progress —
// HB-885 addendum 14 (batch 3.0.32 item 93): the 1:1
// retry-receipt lookup scan noted no hop progress per
// form — a linked peer's four-form scan of
// slow-but-in-bound lookups (each under its own
// store bound, the outbound record under the last
// form) outlived the 3-bound hop window mid-scan, the
// handler charged and restored without a frame, and
// every redelivery repeated the same scan into the
// same abandon: the receipt was never answered though
// the message sat in the store. One form settled is
// now one unit of hop progress, like every other
// bounded phase.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628999@s.whatsapp.net'
const PEER_PN = '628111@s.whatsapp.net'
const PEER_LID = '456@lid'
const PEER_HOSTED_LID = '456@hosted.lid'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 1200; i++) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

class SlowStore extends MemoryMessageStore {
	constructor(delayMs) {
		super()
		this.delayMs = delayMs
		this.getCalls = []
	}
	async get(chatId, id) {
		this.getCalls.push(chatId)
		if (this.delayMs > 0) await sleep(this.delayMs)
		return super.get(chatId, id)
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
		return { me: { id: SELF } }
	}
	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	framesWithId(id) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.id === id)
	}
}

class StubSignal {
	async encryptForPeer(_peerId, plaintext) {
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

const makeRig = (delayMs) => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const notFound = []
	bus.on('messages.retry-not-found', (e) => notFound.push(e))
	const store = new SlowStore(delayMs)
	const service = new MessagesService(port, bus, { store, sleep: async () => {}, lockTimeoutMs: 200 })
	service.start()
	port.identity.link(PEER_PN, PEER_LID)
	// The outbound record sits under the hosted-LID
	// spelling — the last form the scan consults:
	// [PN, LID, hosted PN, hosted LID].
	store.upsert(PEER_HOSTED_LID, {
		id: 'M-SCAN',
		chatId: PEER_HOSTED_LID,
		from: SELF,
		fromMe: true,
		timestamp: 1700000000,
		content: { text: 'halo dari ejaan hosted' }
	})
	return { port, service, store, notFound }
}

test('a four-form scan of in-bound lookups answers the receipt instead of abandoning mid-scan', async () => {
	// 4 forms x 170ms = 680ms against a 600ms hop
	// window (3 x 200ms); each lookup settles inside
	// its own 200ms store bound.
	const { port, service, store, notFound } = makeRig(170)
	try {
		port.inject({ tag: 'receipt', attrs: { from: PEER_LID, id: 'M-SCAN', type: 'retry' } })
		await waitFor(() => port.framesWithId('M-SCAN').length === 1, 'the re-send frame after the full scan')
		assert.equal(notFound.length, 0, 'the stored message was found, not answered not-in-store')
		assert.ok(store.getCalls.length >= 4, `the scan consulted every form, got ${JSON.stringify(store.getCalls)}`)
	} finally {
		service.dispose()
	}
})

test('control: the same scan with a fast store answers immediately', async () => {
	const { port, service } = makeRig(0)
	try {
		port.inject({ tag: 'receipt', attrs: { from: PEER_LID, id: 'M-SCAN', type: 'retry' } })
		await waitFor(() => port.framesWithId('M-SCAN').length === 1, 'the re-send frame')
	} finally {
		service.dispose()
	}
})
