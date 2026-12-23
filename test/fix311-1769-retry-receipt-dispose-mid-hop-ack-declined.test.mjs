// fix311-1769 — HB-885 addendum 17: a retry-receipt handler
// parked mid-hop (bundle injection unsettled) when dispose()
// landed had its race rejected with messages/disposed, which
// the enqueue catch swallowed into `undefined` — the ack was
// accepted although the stanza was never handled, so the
// promised redelivery never happened. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const tick = async (n = 20) => {
	for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
}

const keyBytes = (fill) => new Uint8Array(32).fill(fill)
const bundleReceipt = (id) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [
		{ tag: 'registration', attrs: {}, content: new Uint8Array([0x10, 0x92]) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: keyBytes(7) },
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 1]) },
						{ tag: 'value', attrs: {}, content: keyBytes(8) },
						{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
					]
				}
			]
		}
	]
})

const makeSvc = (signalOver) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const signal = {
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
		...signalOver
	}
	const store = {
		upsert: async () => {},
		get: async (chatId, id) => (chatId === PEER ? { id, chatId: PEER, from: ME, fromMe: true, content: { text: 'hi' }, timestamp: 1700000000000 } : undefined),
		getInbound: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { store, sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 5000 })
	svc.start()
	const inject = (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = h(stanza)
		return result
	}
	return { svc, inject }
}

test('fix1769: dispose mid-hop declines the ack for redelivery', async () => {
	let entered = false
	const h = makeSvc({
		processPeerBundle: () => {
			entered = true
			return new Promise(() => {})
		}
	})
	try {
		const verdict = h.inject(bundleReceipt('K1769-M'))
		await tick()
		assert.equal(entered, true, 'staging: the handler is parked in bundle injection')
		h.svc.dispose()
		assert.equal(await verdict, ACK_DECLINED, 'the unhandled stanza declines its ack')
	} finally {
		h.svc.dispose()
	}
})

test('fix1769 control: a settled retry receipt acks normally', async () => {
	const h = makeSvc({})
	try {
		const verdict = await h.inject(bundleReceipt('K1769-C'))
		assert.notEqual(verdict, ACK_DECLINED)
	} finally {
		h.svc.dispose()
	}
})
