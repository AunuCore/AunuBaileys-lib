// fix310-1678-receipt-sync-throw-generation-gate.test.mjs
// HB-609 addendum 147 (fix1678, batch 3.1.0 item 10): the
// synchronous-throw catch of sendReceiptNode gated its
// 'messages.receipt-failed' emit on !disposed only, while the
// async arms of the same handoff also require the handoff
// generation to still be live (HB-698 addendum 19). A host port
// that reentrantly disposes and restarts the service and then
// throws synchronously announced the dead generation's receipt
// failure into the restarted lifecycle.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const tick = (ms) => new Promise((r) => setTimeout(r, ms))

const baseSignal = {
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

const run = async (mode) => {
	let svcRef
	let acted = false
	const sendNode = (n) => {
		if (n.tag === 'receipt' && !acted) {
			acted = true
			if (mode === 'sync-restart-throw') {
				svcRef.dispose()
				svcRef.start()
				throw new Error('port boom')
			}
			if (mode === 'sync-dispose-throw') {
				svcRef.dispose()
				throw new Error('port boom')
			}
			if (mode === 'async-restart-reject') {
				svcRef.dispose()
				svcRef.start()
				return Promise.reject(new Error('port boom'))
			}
			if (mode === 'sync-live-throw') {
				throw new Error('port boom')
			}
		}
		return undefined
	}
	const bus = new TypedBus()
	const receiptFailed = []
	const upserts = []
	bus.on('messages.receipt-failed', (p) => receiptFailed.push(p))
	bus.on('messages.upsert', (p) => upserts.push(p))
	const handlers = new Map()
	const port = {
		signal: baseSignal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode,
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svcRef = svc
	svc.start()
	try {
		const stanza = {
			tag: 'message',
			attrs: { from: PEER, id: `KA-${mode}`, type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
		}
		for (const h of [...(handlers.get('message') ?? [])]) await h(stanza)
		await tick(30)
		return { receiptFailed: receiptFailed.length, upserts: upserts.length }
	} finally {
		svc.dispose()
	}
}

test('HB-609 addendum 147: a synchronous receipt throw after dispose+restart announces nothing', async () => {
	const live = await run('sync-live-throw')
	assert.equal(live.receiptFailed, 1, 'control: a live synchronous throw still announces receipt-failed')

	const disposeOnly = await run('sync-dispose-throw')
	assert.equal(disposeOnly.receiptFailed, 0, 'control: dispose without restart stays silent')

	const treatment = await run('sync-restart-throw')
	assert.equal(treatment.receiptFailed, 0, 'treatment: the dead generation\'s synchronous throw does not announce into the restarted lifecycle')

	const asyncControl = await run('async-restart-reject')
	assert.equal(asyncControl.receiptFailed, 0, 'control: the async arm keeps its generation gate')
})
