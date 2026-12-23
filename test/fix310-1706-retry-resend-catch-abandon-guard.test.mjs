// fix310-1706-retry-resend-catch-abandon-guard.test.mjs —
// HB-885 addendum 16 (fix1706): the 1:1 re-send catch
// emitted its failure signals from a frame the hop had
// already abandoned, so one logical receipt drew a
// second failure signal after the abandon timeout had
// already declined it for redelivery. The emit gates
// now also require the hop unabandoned; the cap
// rollback and dead-letter drop still run.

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
const waitFor = async (cond) => {
	for (let i = 0; i < 600; i += 1) {
		if (cond()) return true
		await tick()
	}
	return false
}
const gate = () => {
	let resolve
	const promise = new Promise((r) => {
		resolve = r
	})
	return { promise, resolve }
}

const makeSvc = (signal, store, identity) => {
	const bus = new TypedBus()
	const events = { receiptFailed: [], retryUnresolvable: [] }
	bus.on('messages.receipt-failed', (p) => events.receiptFailed.push(p))
	bus.on('messages.retry-unresolvable', (p) => events.retryUnresolvable.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity,
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 200, store })
	svc.start()
	const inject = (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = h(stanza)
		return result
	}
	return { svc, events, sent, inject }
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

test('control: a fast pre-send re-send failure emits exactly one signal', async () => {
	const signal = baseSignal({
		encryptForPeer: async () => {
			throw new SignalError('no-session', 'no-session', {})
		}
	})
	const identity = new IdentityMap()
	identity.link(PEER, LID)
	const store = {
		upsert: async () => {},
		get: async (chatId, id) => (id === 'M1' ? outboundRecord(PEER, 'M1') : undefined),
		getInbound: async () => undefined
	}
	const h = makeSvc(signal, store, identity)
	try {
		const settled = await h.inject(retryReceipt('M1'))
		assert.equal(h.events.receiptFailed.length, 0)
		assert.equal(h.events.retryUnresolvable.length, 1, 'the one signal is the unresolvable verdict')
		assert.notEqual(settled, ACK_DECLINED)
	} finally {
		h.svc.dispose()
	}
})

test('an abandoned hop draws no second failure signal from the re-send catch', async () => {
	const g = gate()
	let encryptSettled = false
	const signal = baseSignal({
		encryptForPeer: async () => {
			await g.promise
			encryptSettled = true
			throw new SignalError('no-session', 'no-session', {})
		}
	})
	const identity = new IdentityMap()
	identity.link(PEER, LID)
	const delay = async () => {
		await new Promise((resolve) => setTimeout(resolve, 180))
	}
	const store = {
		upsert: async () => {},
		get: async (chatId, id) => {
			await delay()
			if (id !== 'M1') return undefined
			return chatId === '999888@hosted.lid' ? outboundRecord(PEER, 'M1') : undefined
		},
		getInbound: async () => {
			await delay()
			return undefined
		}
	}
	const h = makeSvc(signal, store, identity)
	try {
		const processed = h.inject(retryReceipt('M1'))
		assert.equal(
			await waitFor(() => h.events.receiptFailed.some((e) => e.code === 'messages/retry-receipt-timeout')),
			true,
			'the hop abandoned and declined the receipt'
		)
		g.resolve()
		assert.equal(await waitFor(() => encryptSettled), true, 'the abandoned re-send settled pre-send')
		// Give the catch its chance to emit: several ticks
		// past the encrypt settlement.
		await tick()
		await tick()
		await tick()
		const settled = await processed
		assert.equal(settled, ACK_DECLINED)
		assert.equal(h.events.receiptFailed.length, 1, 'only the abandon timeout signal stands')
		assert.equal(h.events.receiptFailed[0].code, 'messages/retry-receipt-timeout')
		assert.equal(h.events.retryUnresolvable.length, 0, 'no second signal from the abandoned frame')
		// The failure is a held lock-timeout (the re-send
		// was still in flight behind the rejected caller),
		// so its charge and dead-letter record stand —
		// only the duplicate emit is suppressed.
		assert.equal(h.svc.deadLetters().length, 1, 'the held failure bookkeeping still ran')
	} finally {
		g.resolve()
		h.svc.dispose()
	}
})
