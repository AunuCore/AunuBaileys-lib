// fix310-1707-receipt-settle-bound-hop-ceiling.test.mjs —
// HB-1035 addendum 60 (fix1707, run-3094): the receipt
// settle bound was 6x the lock bound while one hop
// lives 3x per window across up to 10 progress
// re-arms (33x), so a decline after a re-arm abandon
// landed after the core ack had retired the stanza
// and never triggered the redelivery it exists for.
// The settle bound now derives from the hop ceiling.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const LID = '999888@lid'
const ME = '628111@s.whatsapp.net'
const LOCK_TIMEOUT_MS = 100

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

const makeSvc = (signal, store, identity) => {
	const bus = new TypedBus()
	const events = { receiptFailed: [] }
	bus.on('messages.receipt-failed', (p) => events.receiptFailed.push(p))
	const handlers = new Map()
	const settleBounds = new Map()
	const port = {
		signal,
		identity,
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler, options) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			if (options?.settleBoundMs !== undefined) settleBounds.set(tag, options.settleBoundMs)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: LOCK_TIMEOUT_MS, store })
	svc.start()
	const inject = (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = h(stanza)
		return result
	}
	return { svc, events, inject, settleBounds }
}

const baseSignal = (over) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined,
	...over
})

const outboundRecord = (chatId, id) => ({ id, chatId, from: ME, fromMe: true, content: { text: 'hi' }, timestamp: 1700000000000 })
const retryReceipt = (id) => ({ tag: 'receipt', attrs: { from: PEER, id, type: 'retry' }, content: [] })

test('the declared receipt settle bound covers the hop re-arm ceiling', () => {
	const identity = new IdentityMap()
	const store = { upsert: async () => {}, get: async () => undefined, getInbound: async () => undefined }
	const h = makeSvc(baseSignal({}), store, identity)
	try {
		// One hop window is 3x the lock bound and the hop
		// re-arms on progress up to 10 times: the ceiling
		// a decline can arrive at is 33x.
		assert.ok(
			(h.settleBounds.get('receipt') ?? 0) >= LOCK_TIMEOUT_MS * 33,
			`settleBoundMs ${h.settleBounds.get('receipt')} covers the 33x hop ceiling`
		)
	} finally {
		h.svc.dispose()
	}
})

test('a post-re-arm abandon decline lands inside the settle bound', async () => {
	const identity = new IdentityMap()
	identity.link(PEER, LID)
	let release
	const gatePromise = new Promise((resolve) => {
		release = resolve
	})
	const signal = baseSignal({
		encryptForPeer: async () => {
			await gatePromise
			throw new SignalError('no-session', 'no-session', {})
		}
	})
	const store = {
		upsert: async () => {},
		get: async (chatId, id) => {
			await new Promise((resolve) => setTimeout(resolve, 90))
			if (id !== 'M1') return undefined
			return chatId === '999888@hosted.lid' ? outboundRecord(PEER, 'M1') : undefined
		},
		getInbound: async () => undefined
	}
	const h = makeSvc(signal, store, identity)
	try {
		const started = Date.now()
		const settled = await h.inject(retryReceipt('M1'))
		const elapsed = Date.now() - started
		const bound = h.settleBounds.get('receipt') ?? 0
		assert.equal(settled, ACK_DECLINED, 'the abandon declines for redelivery')
		assert.ok(elapsed > LOCK_TIMEOUT_MS * 6, `the decline arrived past the old 6x bound (elapsed ${elapsed}ms)`)
		assert.ok(elapsed <= bound, `the decline lands inside the declared settle bound (elapsed ${elapsed}ms, bound ${bound}ms)`)
		assert.equal(h.events.receiptFailed.filter((e) => e.code === 'messages/retry-receipt-timeout').length, 1)
	} finally {
		release()
		await tick()
		h.svc.dispose()
	}
})
