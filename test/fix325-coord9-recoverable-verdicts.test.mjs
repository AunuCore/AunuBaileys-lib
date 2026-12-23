// fix325-coord9-recoverable-verdicts.test.mjs — batch
// 3.0.25 COORD9 item 352 (HB-609 addendum 96): a
// message whose first commit failed (or whose decrypt
// timed out) is recorded recoverable, but only a
// 'signal/replayed-message' redelivery drew the
// recovery retry receipt. Other recoverable verdicts
// (decrypt-failed, the group no-sender-key leg) drew
// nothing and the message was lost permanently;
// corrupt-state verdicts were swallowed instead of
// taking their reset recovery. A recoverable record
// now draws the receipt for every re-encryption-
// recoverable verdict, and corrupt verdicts fall
// through to their first-failure reset recovery.
// Fully offline.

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
const GROUP = '120363001@g.us'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const encNode = (attrs, type = 'msg') => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type }, content: new Uint8Array([9, 9, 9]) }]
})
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

const flakyStore = (failCount) => {
	const inner = new MemoryMessageStore()
	let failuresLeft = failCount
	return {
		upsert: async (chatId, message) => {
			if (failuresLeft > 0) {
				failuresLeft -= 1
				throw new Error('store io hiccup')
			}

			return inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
}

const makeService = (opts = {}) => {
	const state = { resets: [] }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => {
			state.resets.push(peerId)
		},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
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
	const ev = { upserts: [], commitFail: [], decryptFail: [], escalation: [] }
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.commit-failed', (event) => ev.commitFail.push(event))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: opts.store ?? new MemoryMessageStore()
	})
	service.start()
	return { port, ev, service, state }
}

test('item 352: a decrypt-failed redelivery of a commit-failed message draws the recovery receipt', async () => {
	let calls = 0
	const s = makeService({
		store: flakyStore(1),
		signal: {
			decryptFromPeer: async () => {
				calls += 1
				// Calls 2+3: the redelivery fails on the
				// canonical slot and on the legacy fallback
				// slot alike, so the verdict stands.
				if (calls === 2 || calls === 3) {
					throw new SignalError('decrypt-failed', 'the consumed ratchet key no longer opens the redelivery')
				}

				return buildMessageProto({ text: 'pulih' })
			}
		}
	})
	try {
		const [first] = s.port.inject(encNode({ from: PEER, id: 'R352A' }))
		assert.equal(await first, ACK_DECLINED, 'the uncommitted stanza declines the ack')
		assert.equal(s.ev.commitFail.length, 1)
		assert.equal(retryReceipts(s.port).length, 0)

		const [second] = s.port.inject(encNode({ from: PEER, id: 'R352A' }))
		await second
		await sleep(10)
		assert.equal(retryReceipts(s.port).length, 1, 'the decrypt-failed verdict draws the recovery receipt')
		assert.equal(s.ev.upserts.length, 0, 'the redelivery itself never committed')
		assert.equal(s.ev.escalation.length, 0, 'no strike against the healthy session')
		assert.deepEqual(s.state.resets, [], 'no reset for a recoverable verdict')

		const [third] = s.port.inject(encNode({ from: PEER, id: 'R352A' }))
		await third
		await sleep(10)
		assert.equal(s.ev.upserts.length, 1, 'the fresh re-encryption commits')
		assert.equal(deliveryReceipts(s.port).length, 1)
	} finally {
		s.service.dispose()
	}
})

test('item 352: a group no-sender-key redelivery of a commit-failed message draws the recovery receipt', async () => {
	let calls = 0
	const s = makeService({
		store: flakyStore(1),
		signal: {
			decryptFromGroup: async () => {
				calls += 1
				// Calls 2+3: canonical and legacy fallback
				// slots both lack the consumed iteration.
				if (calls === 2 || calls === 3) {
					throw new SignalError('no-sender-key', 'the sender-key iteration was consumed by the uncommitted first delivery')
				}

				return buildMessageProto({ text: 'grup pulih' })
			}
		}
	})
	try {
		const node = () => encNode({ from: GROUP, participant: PEER, id: 'R352B' }, 'skmsg')
		const [first] = s.port.inject(node())
		assert.equal(await first, ACK_DECLINED)
		assert.equal(s.ev.commitFail.length, 1)

		const [second] = s.port.inject(node())
		await second
		await sleep(10)
		assert.equal(retryReceipts(s.port).length, 1, 'the group verdict draws the recovery receipt')
		assert.equal(retryReceipts(s.port)[0].attrs.to, GROUP)
		assert.equal(retryReceipts(s.port)[0].attrs.participant, PEER, 'the receipt names the sender as participant')
		assert.equal(s.ev.upserts.length, 0, 'the redelivery itself never committed')
		assert.equal(s.ev.escalation.length, 0)
		assert.deepEqual(s.state.resets, [])

		const [third] = s.port.inject(node())
		await third
		await sleep(10)
		assert.equal(s.ev.upserts.length, 1, 'the fresh re-encryption commits')
	} finally {
		s.service.dispose()
	}
})

test('item 352: a corrupt-session redelivery of a commit-failed message takes the reset recovery', async () => {
	let calls = 0
	const s = makeService({
		store: flakyStore(1),
		signal: {
			decryptFromPeer: async () => {
				calls += 1
				// Calls 2+3: the corrupt record fails the
				// canonical slot and the legacy fallback
				// slot alike.
				if (calls === 2 || calls === 3) {
					throw new SignalError('corrupt-session', 'the stored session record fails its load guard')
				}

				return buildMessageProto({ text: 'pulih' })
			}
		}
	})
	try {
		const [first] = s.port.inject(encNode({ from: PEER, id: 'R352C' }))
		assert.equal(await first, ACK_DECLINED)
		assert.equal(s.ev.commitFail.length, 1)

		const [second] = s.port.inject(encNode({ from: PEER, id: 'R352C' }))
		await second
		await sleep(10)
		assert.equal(s.ev.escalation.length, 1, 'the corrupt verdict escalates at the first failure')
		assert.ok(s.state.resets.length >= 1, 'the corrupt session is reset')
		assert.equal(retryReceipts(s.port).length, 1, 'the reset recovery sends its retry receipt')
	} finally {
		s.service.dispose()
	}
})

test('item 352 control: a parse-failed-only record still draws no receipt on a decrypt-failed redelivery', async () => {
	let calls = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				calls += 1
				if (calls === 1) {
					return new Uint8Array([0xff, 0xfe, 0xfd, 0xfc, 0xfb])
				}

				throw new SignalError('decrypt-failed', 'the consumed ratchet key no longer opens the redelivery')
			}
		}
	})
	try {
		const [first] = s.port.inject(encNode({ from: PEER, id: 'R352D' }))
		await first
		await sleep(10)
		assert.equal(s.ev.decryptFail.length, 1, 'the parse failure surfaced')
		const [second] = s.port.inject(encNode({ from: PEER, id: 'R352D' }))
		await second
		await sleep(10)
		assert.equal(retryReceipts(s.port).length, 0, 'unparseable content cannot be recovered by re-encryption')
		assert.equal(s.ev.escalation.length, 0)
		assert.deepEqual(s.state.resets, [])
	} finally {
		s.service.dispose()
	}
})

test('item 352 control: decrypt-failed without a recoverable record still strikes toward escalation', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('decrypt-failed', 'genuine session failure')
			}
		}
	})
	try {
		for (const id of ['R352E1', 'R352E2', 'R352E3']) {
			const [settled] = s.port.inject(encNode({ from: PEER, id }))
			await settled
			await sleep(10)
		}

		assert.equal(s.ev.escalation.length, 1, 'three genuine failures escalate')
		assert.ok(s.state.resets.length >= 1, 'the threshold recovery resets')
		// fix1758 amendment: below-threshold failures draw their own
		// bundled receipts too — three receipts, escalation + reset
		// core unchanged.
		assert.equal(retryReceipts(s.port).length, 3, 'one receipt per lost message incl. the threshold recovery (fix1758)')
	} finally {
		s.service.dispose()
	}
})
