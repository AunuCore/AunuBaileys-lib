// Fix 3.0.26 batch B1-messages — receipt/retry regressions:
// HB-1043 add. 35 (item 15), HB-609 add. 108 (item 150),
// HB-1038 add. 10 (item 148), HB-885 add. 9 (item 38).
// Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 600; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
const deferred = () => {
	let resolve
	const promise = new Promise((res) => {
		resolve = res
	})
	return { promise, resolve }
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (opts = {}) => {
	const ev = { upserts: [], receiptFail: [], deadLetters: [], decryptFail: [] }
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_groupId, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...(opts.signal ?? {})
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
			if (opts.onSendNode !== undefined) {
				return opts.onSendNode(node)
			}

			return undefined
		},
		sendNodeTracked: opts.sendNodeTracked ?? (async (node) => {
			port.sent.push(node)
		}),
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
	bus.on('messages.dead-letter', (event) => ev.deadLetters.push(event.entry))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service, store }
}

const encNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
const retryCountOf = (receipt) => receipt.content?.find((child) => child.tag === 'retry')?.attrs?.count

test('HB-1043 add. 35 (item 15): a receipt handoff that never settles fails at the bound and re-receipts on redelivery', async () => {
	const gate = deferred()
	let receiptSends = 0
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 40 },
		onSendNode: (node) => {
			if (node.tag === 'receipt') {
				receiptSends += 1
				if (receiptSends === 1) {
					return gate.promise
				}
			}

			return undefined
		}
	})
	try {
		const [first] = s.port.inject(encNode('B1-15'))
		await first
		await waitFor(() => s.ev.receiptFail.length === 1, 'the bound verdict lands')
		assert.equal(s.ev.receiptFail[0].code, 'transport/send-failed')
		// The late settlement is ignored: the dedup mark was
		// never confirmed, so the redelivery re-receipts.
		gate.resolve()
		await sleep(30)
		const [second] = s.port.inject(encNode('B1-15'))
		await second
		await waitFor(() => deliveryReceipts(s.port).length === 2, 'the redelivery re-receipts')
	} finally {
		gate.resolve()
		s.service.dispose()
	}
})

test('HB-609 add. 108 (item 150): an in-flight receipt reservation blocks the duplicate receipt', async () => {
	const gate = deferred()
	let receiptSends = 0
	const s = makeService({
		onSendNode: (node) => {
			if (node.tag === 'receipt') {
				receiptSends += 1
				if (receiptSends === 1) {
					return gate.promise
				}
			}

			return undefined
		}
	})
	try {
		const [first] = s.port.inject(encNode('B1-150'))
		await first
		assert.equal(deliveryReceipts(s.port).length, 1)
		// Redelivery while the first handoff is still
		// unconfirmed: the reservation already covers it.
		const [second] = s.port.inject(encNode('B1-150'))
		await second
		await sleep(40)
		assert.equal(deliveryReceipts(s.port).length, 1, 'no second receipt while the first is in flight')
		gate.resolve()
		await sleep(30)
		const [third] = s.port.inject(encNode('B1-150'))
		await third
		await sleep(40)
		assert.equal(deliveryReceipts(s.port).length, 1, 'the confirmed mark keeps later redeliveries receipt-free')
	} finally {
		gate.resolve()
		s.service.dispose()
	}
})

test('HB-609 add. 108 (item 150): concurrent recovery receipts stamp distinct counts', async () => {
	const gate = deferred()
	let retrySends = 0
	const s = makeService({
		onSendNode: (node) => {
			if (node.tag === 'receipt' && node.attrs?.type === 'retry') {
				retrySends += 1
				if (retrySends === 1) {
					return gate.promise
				}
			}

			return undefined
		},
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('no-session', 'no session for peer')
			}
		}
	})
	try {
		const [first] = s.port.inject(encNode('B1-150S'))
		await first
		await waitFor(() => retryReceipts(s.port).length === 1, 'first recovery receipt')
		assert.equal(retryCountOf(retryReceipts(s.port)[0]), '1')
		// The first handoff is still unconfirmed; the second
		// build must stamp past the reservation, not repeat 1.
		const [second] = s.port.inject(encNode('B1-150S'))
		await second
		await waitFor(() => retryReceipts(s.port).length === 2, 'second recovery receipt')
		assert.equal(retryCountOf(retryReceipts(s.port)[1]), '2')
	} finally {
		gate.resolve()
		s.service.dispose()
	}
})

test('HB-1038 add. 10 (item 148): the load-phase recovery series caps at the re-send bound and dead-letters once', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('no-session', 'no session for peer')
			}
		}
	})
	try {
		for (let round = 0; round < 7; round++) {
			const [delivery] = s.port.inject(encNode('B1-148'))
			await delivery
		}

		assert.equal(retryReceipts(s.port).length, 5, 'five recovery receipts, then the cap')
		assert.equal(s.ev.deadLetters.length, 1, 'the cap verdict records once')
		assert.equal(s.ev.deadLetters[0].errorCode, 'messages/recovery-receipt-limit')
	} finally {
		s.service.dispose()
	}
})

test('HB-885 add. 9 (item 38): an abandoned handler restores only its own cap unit', async () => {
	const gate = deferred()
	let bundleCalls = 0
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 40 },
		signal: {
			// Bundle injection is the slow phase: its
			// provider bound (30 lock bounds) outlasts
			// the receipt chain's hop bound (3), so
			// handler 2 parks inside it while the chain
			// frees and a redelivery handler charges
			// concurrently.
			processPeerBundle: async () => {
				bundleCalls += 1
				if (bundleCalls === 1) {
					await gate.promise
				}
			}
		}
	})
	const beBytes = (value, length) => {
		const bytes = Buffer.alloc(length)
		bytes.writeUIntBE(value, 0, length)
		return new Uint8Array(bytes)
	}
	const retryReceipt = (withBundle = false) => ({
		tag: 'receipt',
		attrs: { type: 'retry', from: PEER, id: 'B1-38' },
		content: withBundle
			? [
					{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
					{
						tag: 'keys',
						attrs: {},
						content: [
							{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
							{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
							{
								tag: 'skey',
								attrs: {},
								content: [
									{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
									{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
									{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
								]
							},
							{
								tag: 'prekey',
								attrs: {},
								content: [
									{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
									{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
								]
							}
						]
					}
				]
			: [{ tag: 'retry', attrs: { count: '1' } }]
	})
	const resends = () => s.port.sent.filter((node) => node.tag === 'message').length
	try {
		await s.service.send(PEER, { text: 'cap me' }, { messageId: 'B1-38' })
		assert.equal(resends(), 1)
		// Receipt 1: charge 1, resend lands.
		s.port.inject(retryReceipt())
		await waitFor(() => resends() === 2, 'resend 1 lands')
		// Receipt 2 carries a bundle: charge 2, then
		// the injection parks past the hop bound.
		s.port.inject(retryReceipt(true))
		await waitFor(() => bundleCalls === 1, 'bundle injection in flight')
		await sleep(250)
		// Receipt 3 runs on the freed chain: charge 3,
		// its resend lands.
		s.port.inject(retryReceipt())
		await waitFor(() => resends() === 3, 'resend 3 lands')
		// Handler 2 wakes, sees its hop abandoned and
		// restores: one unit decrements (3 -> 2), never
		// the pre-charge snapshot (which would erase
		// receipt 3's charge and stand at 1).
		gate.resolve()
		await sleep(150)
		// Standing charge 2: three more receipts resend
		// (charges 3-5); the next charge hits the cap.
		for (let round = 0; round < 3; round++) {
			s.port.inject(retryReceipt())
			await sleep(80)
		}

		assert.equal(resends(), 6, 'receipts 4-6 resend')
		s.port.inject(retryReceipt())
		await sleep(120)
		assert.equal(resends(), 6, 'the cap refuses the next resend')
	} finally {
		gate.resolve()
		s.service.dispose()
	}
})
