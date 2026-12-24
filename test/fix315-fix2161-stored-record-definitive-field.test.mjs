// fix2161 (HB-737 addendum 18): a stored record carrying
// the definitive failure fields beside lawful material
// passed validation, so a retry receipt burned the re-send
// cap with no frame and no verdict, and readMessages
// counted it as read. It is no record now, answered before
// any charge like the error-only record. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const makeService = () => {
	const inner = new MemoryMessageStore()
	let answer
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => (answer === undefined ? inner.get(chatId, id) : answer(chatId, id)),
		getInbound: (chatId, id) => (answer === undefined ? inner.getInbound(chatId, id) : answer(chatId, id))
	}
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const sent = []
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) },
		sendNodeTracked: async (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const bus = new TypedBus()
	const ev = { retryNotFound: [], retryStoreFailed: [] }
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	bus.on('messages.retry-store-failed', (event) => ev.retryStoreFailed.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store })
	service.start()
	const injectRetry = async (id) => {
		const node = { tag: 'receipt', attrs: { from: PEER, id, type: 'retry' }, content: [] }
		await Promise.all([...(handlers.get('receipt') ?? [])].map((handler) => handler(node)))
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
	return {
		service,
		sent,
		ev,
		injectRetry,
		inner,
		setAnswer: (fn) => {
			answer = fn
		}
	}
}

const framesTo = (sent, id) => sent.filter((node) => node.tag === 'message' && node.attrs?.id === id)

test('fix2161 control: a lawful stored record re-sends on a retry receipt', async () => {
	const rig = makeService()
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'REC2161-C' })
		assert.equal(framesTo(rig.sent, 'REC2161-C').length, 1)
		await rig.injectRetry('REC2161-C')
		assert.equal(framesTo(rig.sent, 'REC2161-C').length, 2, 'the re-send frame departed')
		assert.equal(rig.ev.retryNotFound.length, 0)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, fields] of [
	['an error field', { error: 'store read failed' }],
	['acknowledged false', { acknowledged: false }]
]) {
	test(`fix2161: a stored record with ${label} answers not-in-store, cap unburned`, async () => {
		const rig = makeService()
		try {
			await rig.service.send(PEER, { text: 'halo' }, { messageId: 'REC2161-T' })
			const record = rig.inner.get(PEER, 'REC2161-T')
			assert.ok(record)
			rig.setAnswer(() => ({ ...record, ...fields }))
			for (let i = 0; i < 5; i++) {
				await rig.injectRetry('REC2161-T')
			}
			assert.equal(framesTo(rig.sent, 'REC2161-T').length, 1, 'no re-send frame')
			assert.equal(rig.ev.retryNotFound.length, 5)
			assert.ok(rig.ev.retryNotFound.every((event) => event.reason === 'not-in-store'))
			assert.equal(rig.ev.retryStoreFailed.length, 0)
			// The cap was never charged: the lawful record still re-sends.
			rig.setAnswer(undefined)
			await rig.injectRetry('REC2161-T')
			assert.equal(framesTo(rig.sent, 'REC2161-T').length, 2, 'the lawful record re-sends after five refused reads')
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2161: readMessages does not count a definitive-field record as read', async () => {
	const inbound = {
		id: 'REC2161-R',
		chatId: PEER,
		fromMe: false,
		from: PEER,
		content: { text: 'halo' },
		timestamp: 1765000000
	}
	const rig = makeService()
	try {
		rig.inner.upsert(PEER, inbound)
		rig.setAnswer(() => ({ ...inbound, error: 'store read failed' }))
		const counted = await rig.service.readMessages(PEER, ['REC2161-R'])
		assert.equal(counted, 0)
	} finally {
		rig.service.dispose()
	}

	const lawful = makeService()
	try {
		lawful.inner.upsert(PEER, inbound)
		const countedLawful = await lawful.service.readMessages(PEER, ['REC2161-R'])
		assert.equal(countedLawful, 1)
	} finally {
		lawful.service.dispose()
	}
})

test('fix2161 contrast: an error-only stored answer answers not-in-store', async () => {
	const rig = makeService()
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'REC2161-X' })
		rig.setAnswer(() => ({ error: 'store read failed' }))
		await rig.injectRetry('REC2161-X')
		assert.equal(framesTo(rig.sent, 'REC2161-X').length, 1)
		assert.equal(rig.ev.retryNotFound.length, 1)
		assert.equal(rig.ev.retryNotFound[0].reason, 'not-in-store')
	} finally {
		rig.service.dispose()
	}
})
