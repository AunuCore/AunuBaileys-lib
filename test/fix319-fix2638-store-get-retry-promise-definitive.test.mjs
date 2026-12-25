// fix2638 (HB-1015 addendum 176): a lawful outbound record
// inside a store.get Promise carrying definitive failure
// fields was trusted by the retry-receipt lookup, so the
// message re-sent although the store stated the read failed.
// The Promise is judged before adoption, so it is no record,
// exactly like an error-only answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const markedPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)

const makeService = () => {
	const inner = new MemoryMessageStore()
	let answer
	const store = {
		upsert: (chatId, message) => inner.upsert(chatId, message),
		get: (chatId, id) => (answer === undefined ? inner.get(chatId, id) : answer(chatId, id))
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
	const ev = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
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

const run = async (answerOf) => {
	const rig = makeService()
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'REC2638' })
		assert.equal(framesTo(rig.sent, 'REC2638').length, 1)
		const record = rig.inner.get(PEER, 'REC2638')
		assert.ok(record)
		rig.setAnswer(() => answerOf(record))
		await rig.injectRetry('REC2638')
		return rig
	} finally {
		rig.service.dispose()
	}
}

test('fix2638 control: a lawful record Promise with empty refusal fields re-sends', async () => {
	for (const fields of LAWFUL) {
		const rig = await run((record) => markedPromise(record, fields))
		assert.equal(framesTo(rig.sent, 'REC2638').length, 2, JSON.stringify(fields))
		assert.equal(rig.ev.retryNotFound.length, 0)
	}
})

test('fix2638: a definitive record Promise is no record, not-in-store', async () => {
	for (const fields of DEFINITIVE) {
		const rig = await run((record) => markedPromise(record, fields))
		assert.equal(framesTo(rig.sent, 'REC2638').length, 1, JSON.stringify(fields))
		assert.equal(rig.ev.retryNotFound.length, 1)
		assert.equal(rig.ev.retryNotFound[0].reason, 'not-in-store')
	}
})

test('fix2638 contrast: an error-only store answer keeps the not-in-store verdict', async () => {
	const rig = await run(() => ({ error: 'refused' }))
	assert.equal(framesTo(rig.sent, 'REC2638').length, 1)
	assert.equal(rig.ev.retryNotFound.length, 1)
	assert.equal(rig.ev.retryNotFound[0].reason, 'not-in-store')
})
