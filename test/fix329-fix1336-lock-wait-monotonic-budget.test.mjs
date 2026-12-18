// fix329-fix1336 — HB-1047 addendum 6: the multi-form
// lock-wait budget was measured on the wall clock —
// a wall correction forward during acquisition
// expired the budget instantly (lock-timeout beside
// a free form) and one backward stretched the wait
// past its bound. The budget now measures monotonic
// elapsed time; the per-form timers already did.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PEER = '628222@s.whatsapp.net'
const PEER_LID = '628222@lid'
const ME = '628111@s.whatsapp.net'
const T0 = 1700000000000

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

const linkedIdentity = {
	pnFor: (jid) => (jid === PEER_LID ? PEER : undefined),
	lidFor: (jid) => (jid === PEER ? PEER_LID : undefined),
	linkAltClaim: () => false
}

const makeSvc = (signal, opts = {}) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: linkedIdentity,
		sendNode: (n) => { sent.push(n) },
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => T0, ...(opts.service ?? {}) })
	svc.start()
	return { svc, sent }
}

const codeOf = (e) => (e && typeof e === 'object' && 'code' in e ? e.code : String(e))

const runCase = async (jumpMs, holdMs, lockTimeoutMs) => {
	let encryptCalls = 0
	const signal = baseSignal({
		encryptForPeer: async () => {
			encryptCalls += 1
			if (encryptCalls === 1) await sleep(holdMs)
			return { kind: 'msg', body: new Uint8Array([1]) }
		}
	})
	let armed = false
	let armCalls = 0
	const nowFn = () => {
		if (!armed) return T0
		armCalls += 1
		return armCalls === 1 ? T0 : T0 + jumpMs
	}
	const h = makeSvc(signal, { service: { lockTimeoutMs, now: nowFn } })
	try {
		const aPromise = h.svc.send(PEER, { text: 'A' }, { messageId: 'K1A' }).catch((e) => e)
		await sleep(30)
		armed = true
		const startedAt = Date.now()
		const bResult = await h.svc.send(PEER_LID, { text: 'B' }, { messageId: 'K1B' }).catch((e) => e)
		const bMs = Date.now() - startedAt
		const aResult = await aPromise
		return { aResult, bResult, bMs, frames: h.sent.filter((n) => n.tag === 'message').map((n) => n.attrs.id) }
	} finally {
		h.svc.dispose()
	}
}

test('HB-1047 add. 6: a wall jump forward during multi-form acquisition does not expire the wait budget', async () => {
	const { bResult, frames } = await runCase(120000, 150, 5000)
	assert.equal(bResult && bResult.id, 'K1B', `B waits for the freeing form and sends (got ${codeOf(bResult)})`)
	assert.deepEqual(frames, ['K1A', 'K1B'])
})

test('HB-1047 add. 6: a wall jump backward does not stretch the wait past its bound', async () => {
	const { bResult, bMs } = await runCase(-120000, 2000, 300)
	assert.equal(codeOf(bResult), 'messages/lock-timeout', `B times out on the real bound (got ${codeOf(bResult)})`)
	assert.ok(bMs < 1500, `B settled near the 300 ms bound, not after the 2000 ms hold (took ${bMs} ms)`)
})
