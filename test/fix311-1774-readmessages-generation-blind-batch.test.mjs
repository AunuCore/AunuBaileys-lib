// fix311-1774 — HB-698 addendum 59: readMessages checked only
// `disposed` in its async batch. A dispose()+start() landing
// while the first async store lookup was parked left the batch
// running in the new generation: the second id's receipt was
// sent and counted by a lifecycle that never asked for it.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const tick = async (n = 10) => {
	for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r))
}

const recordOf = (id) => ({
	id,
	chatId: PEER,
	from: PEER,
	fromMe: false,
	timestamp: 1700000000,
	content: { text: 'hi' }
})

const makeSvc = (store) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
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
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) }, // fix2002: void ack; push() number is a refused primitive ack
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { store, sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 5000 })
	svc.start()
	return { svc, sent }
}

const receiptsOf = (sent) => sent.filter((n) => n.tag === 'receipt')

test('fix1774 control: async store batch sends both receipts without a restart', async () => {
	const store = {
		upsert: async () => {},
		get: async (_chat, id) => recordOf(id),
		getInbound: async (_chat, id) => recordOf(id)
	}
	const h = makeSvc(store)
	try {
		const count = await h.svc.readMessages(PEER, ['K1774M1', 'K1774M2'])
		assert.equal(count, 2)
		assert.deepEqual(receiptsOf(h.sent).map((n) => n.attrs.id), ['K1774M1', 'K1774M2'])
	} finally {
		h.svc.dispose()
	}
})

test('fix1774: dispose+restart mid-lookup stops the batch in the new generation', async () => {
	let releaseFirst
	const firstLookup = new Promise((resolve) => { releaseFirst = resolve })
	let firstParked = false
	const store = {
		upsert: async () => {},
		get: async (_chat, id) => recordOf(id),
		getInbound: async (_chat, id) => {
			if (id === 'K1774M1' && !firstParked) {
				firstParked = true
				return firstLookup
			}
			return recordOf(id)
		}
	}
	const h = makeSvc(store)
	try {
		const pending = h.svc.readMessages(PEER, ['K1774M1', 'K1774M2'])
		assert.equal(typeof pending?.then, 'function', 'async store settles asynchronously')
		await tick()
		h.svc.dispose()
		h.svc.start()
		releaseFirst(recordOf('K1774M1'))
		const count = await pending
		assert.equal(count, 0, 'no receipt counted by the dead generation')
		assert.deepEqual(receiptsOf(h.sent), [], 'no receipt frame leaves in the new generation')
	} finally {
		h.svc.dispose()
	}
})
