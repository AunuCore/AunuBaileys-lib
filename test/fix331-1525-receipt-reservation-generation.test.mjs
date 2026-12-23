// fix1525 (HB-609 addendum 143): receipt and retry-stamp
// reservations were plain key sets, and dispose() clears them — so
// a dead generation's late transport rejection released the LIVE
// generation's fresh reservation for the same key. The next
// redelivery then sent a duplicate delivery receipt, and the next
// retry receipt reused a stamp whose predecessor was still in
// flight. Reservations now carry an owner token (stamps a
// generation), and a settle callback releases only its own.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const flush = async () => {
	for (let i = 0; i < 20; i++) {
		await sleep(2)
	}
}
const waitFor = async (pred, label, budgetMs = 2000) => {
	for (let waited = 0; waited < budgetMs; waited += 5) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	if (pred()) {
		return
	}

	throw new Error(`timeout: ${label}`)
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.failDecrypt = false
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2]), keyId: 100 }
	}

	async encryptForGroup(_g, p) {
		return p
	}

	async encryptForPeer(_p, b) {
		return { kind: 'msg', body: b }
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		const pub = (f) => {
			const o = new Uint8Array(33)
			o[0] = 5
			o.fill(f, 1)
			return o
		}
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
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

	async decryptFromGroup() {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub group')
		}

		return this.plaintext
	}

	async decryptFromPeer() {
		if (this.failDecrypt) {
			throw new SignalError('decrypt-failed', 'stub')
		}

		return this.plaintext
	}

	async processGroupDistribution() {}
}

class DeferredPort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.handlers = new Map()
		this.receiptFrames = []
		this.sent = []
	}

	sendNode(node) {
		this.sent.push(node)
		if (node.tag === 'receipt') {
			let resolve
			let reject
			const promise = new Promise((res, rej) => {
				resolve = res
				reject = rej
			})
			const frame = { node, resolve, reject, settled: false }
			this.receiptFrames.push(frame)
			return promise
		}

		return undefined
	}

	async query() {
		throw new Error('no query')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => { set.delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: A_JID } }
	}

	inject(node) {
		for (const h of [...(this.handlers.get(node.tag) ?? [])]) {
			h(node)
		}
	}

	deliveryReceipts() {
		return this.receiptFrames.filter((f) => f.node.attrs?.type === undefined)
	}

	retryReceipts() {
		return this.receiptFrames.filter((f) => f.node.attrs?.type === 'retry')
	}
}

const incoming = (id) => ({
	tag: 'message',
	attrs: { from: B_JID, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

const makeService = () => {
	const signal = new StubSignal()
	const port = new DeferredPort(signal)
	const bus = new TypedBus()
	const upserts = []
	bus.on('messages.upsert', ({ message }) => upserts.push(message))
	const service = new MessagesService(port, bus, { sleep: async () => {}, lockTimeoutMs: 60_000 })
	service.start()
	return { signal, port, bus, service, upserts }
}
const stampOf = (frame) => frame.node.content?.find((c) => c.tag === 'retry')?.attrs?.count

test('a dead generation rejection does not steal the live receipt reservation', async (t) => {
	const { port, service, upserts } = makeService()
	t.after(() => service.dispose())
	port.inject(incoming('M-1'))
	await waitFor(() => upserts.length === 1, 'M-1 upsert')
	await waitFor(() => port.deliveryReceipts().length === 1, 'receipt R1')
	service.dispose()
	service.start()
	port.inject(incoming('M-1'))
	await waitFor(() => port.deliveryReceipts().length === 2, 'receipt R2 gen2')
	// The gen1 handoff fails late, after gen2 reserved the same keys.
	port.deliveryReceipts()[0].reject(new Error('late gen1 transport failure'))
	await flush()
	port.inject(incoming('M-1'))
	await flush()
	assert.equal(port.deliveryReceipts().length, 2, 'no duplicate receipt frame')
	port.deliveryReceipts()[1].resolve()
	await flush()
	port.inject(incoming('M-1'))
	await flush()
	assert.equal(port.deliveryReceipts().length, 2, 'the confirmed receipted mark stands')
	service.dispose()
})

test('a dead generation rejection does not steal the live retry stamp', async (t) => {
	const { signal, port, service } = makeService()
	t.after(() => service.dispose())
	signal.failDecrypt = true
	const driveUntilRetryFrame = async (target, label) => {
		for (let i = 0; i < 15 && port.retryReceipts().length < target; i++) {
			port.inject(incoming('F-1'))
			await flush()
		}

		await waitFor(() => port.retryReceipts().length >= target, label)
	}
	await driveUntilRetryFrame(1, 'retry RR1')
	service.dispose()
	service.start()
	await driveUntilRetryFrame(2, 'retry RR2')
	port.retryReceipts()[0].reject(new Error('late gen1 transport failure'))
	await flush()
	await driveUntilRetryFrame(3, 'retry RR3')
	const s2 = Number(stampOf(port.retryReceipts()[1]))
	const s3 = Number(stampOf(port.retryReceipts()[2]))
	assert.equal(s3, s2 + 1, 'the next stamp advances while its predecessor is still in flight')
	service.dispose()
})
