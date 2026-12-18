// fix329-retry-store-failed-abandon-guard.test.mjs —
// batch 3.0.29 item 52 (HB-885 addendum 11, fix1319): a
// retry-receipt hop abandoned by its bound while the store
// lookup was still running emitted
// messages.retry-store-failed beside the hop timeout's
// retry-receipt-timeout — two failure signals for one
// receipt. The lookup catch now checks the abandonment
// before emitting; a fast store failure on a live hop
// still emits.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const PEER_LID = '123456789012345@lid'
const ME = '628111@s.whatsapp.net'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const baseSignal = () => ({
	encryptForPeer: async (_slot, bytes) => ({ kind: 'msg', body: new Uint8Array(bytes) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => new Uint8Array([1]),
	decryptFromGroup: async () => new Uint8Array([1]),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined
})

const run = async (getImpl) => {
	const bus = new TypedBus()
	const events = { receiptFailed: [], retryStoreFailed: [] }
	bus.on('messages.receipt-failed', (p) => events.receiptFailed.push(p))
	bus.on('messages.retry-store-failed', (p) => events.retryStoreFailed.push(p))
	const handlers = new Map()
	let getCalls = 0
	const store = {
		get: async () => {
			getCalls += 1
			return getImpl(getCalls)
		},
		upsert: async () => {}
	}
	const port = {
		signal: baseSignal(),
		identity: {
			pnFor: (jid) => (jid === PEER_LID ? PEER : undefined),
			lidFor: (jid) => (jid === PEER ? PEER_LID : undefined),
			linkAltClaim: () => false
		},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60, store })
	svc.start()
	let ack
	for (const h of [...(handlers.get('receipt') ?? [])]) {
		ack = await h({ tag: 'receipt', attrs: { from: PEER, id: 'ABANDON1', type: 'retry' }, content: [] })
	}
	await sleep(300)
	const outcome = { ack, getCalls, receiptFailed: events.receiptFailed.map((e) => e.code), retryStoreFailed: events.retryStoreFailed.length }
	svc.dispose()
	return outcome
}

test('fix1319: a store failure landing after the hop abandoned emits no retry-store-failed', async () => {
	const outcome = await run(async (call) => {
		await sleep(55)
		if (call >= 4) throw new Error('store io failure')
		return undefined
	})
	assert.equal(outcome.ack, ACK_DECLINED, 'the hop timeout declines the ack for redelivery')
	assert.ok(outcome.receiptFailed.includes('messages/retry-receipt-timeout'), `the timeout signal stands (${outcome.receiptFailed.join(',')})`)
	assert.equal(outcome.retryStoreFailed, 0, 'the abandoned frame emits no second failure signal')
})

test('fix1319 control: a fast store failure on a live hop still emits retry-store-failed', async () => {
	const outcome = await run(async () => {
		throw new Error('store io failure')
	})
	assert.equal(outcome.retryStoreFailed, 1)
})
