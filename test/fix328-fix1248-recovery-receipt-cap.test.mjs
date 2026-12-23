// fix1248 (HB-1038 add. 13): the recovery-receipt send was uncapped —
// every redelivery of one undecryptable message reset the session
// and sent another retry receipt with a rising count stamp, forever.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const err = (suffix) => new SignalError(suffix, suffix)

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [], escalation: [], deadLetter: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
	bus.on('messages.dead-letter', (p) => events.deadLetter.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) },
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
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

const validBundleSignal = (decryptImpl, counter) => baseSignal({
	decryptFromPeer: decryptImpl,
	resetPeer: async () => { counter.resets += 1 },
	ownPreKeyBundle: async () => ({
		signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
		preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
	}),
	identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
	registrationId: async () => 42
})

const msgStanza = (id, content) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content })
const enc = (type, body) => ({ tag: 'enc', attrs: { type }, content: body })
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')
const stampsOf = (sent) => retryReceipts(sent).map((n) => n.content.find((c) => c.tag === 'retry')?.attrs?.count)

const runFailures = async (decryptImpl, id, times, alternateIds = false) => {
	const counter = { resets: 0 }
	const h = makeSvc(validBundleSignal(decryptImpl, counter))
	try {
		for (let i = 0; i < times; i++) await h.inject(msgStanza(alternateIds ? `${id}-${i % 2 === 0 ? 'A' : 'B'}` : id, [enc('msg', new Uint8Array([9]))]))
		return {
			receipts: retryReceipts(h.sent).length,
			stamps: stampsOf(h.sent),
			resets: counter.resets,
			escalations: h.events.escalation.length,
			deadLetters: h.svc.deadLetters().map((d) => d.errorCode)
		}
	} finally {
		h.svc.dispose()
	}
}

test('fix1248 strike path caps recovery receipts at five and dead-letters once', async () => {
	// Batch 3.1.2 amendment (fix1939): redeliveries of one id
	// no longer advance the strike run, so the strike path is
	// driven with two alternating failing ids. The stamp
	// series and its cap are per message id: each series
	// still caps at five receipts (stamps 1..5) and
	// dead-letters once, and the run still escalates at
	// every threshold multiple.
	const r = await runFailures(async () => { throw err('decrypt-failed') }, 'F1248M1', 18, true)
	assert.equal(r.receipts, 10)
	assert.deepEqual(r.stamps, ['1', '1', '2', '2', '3', '3', '4', '4', '5', '5'])
	// fix1758 amendment: below-threshold receipts spend each
	// stamp series earlier, so both caps exhaust (failure 10)
	// before the later threshold multiples — resets at
	// failures 3, 6 and 9 only; cap + dead-letter +
	// escalation core unchanged.
	assert.equal(r.resets, 3)
	assert.deepEqual(r.deadLetters, ['messages/recovery-receipt-limit', 'messages/recovery-receipt-limit'])
	assert.equal(r.escalations, 6)
})

test('fix1248 MAC path caps recovery receipts at five and dead-letters once', async () => {
	// Batch 3.1.3 amendment (fix1959): redeliveries of one id
	// no longer advance the MAC run, so the MAC path is driven
	// with two alternating failing ids like the strike path.
	// The stamp series and its cap are per message id: each
	// series still caps at five receipts (stamps 1..5) and
	// dead-letters once, and the run still escalates at every
	// threshold multiple.
	const r = await runFailures(async () => { throw err('mac-failed') }, 'F1248M2', 18, true)
	assert.equal(r.receipts, 10)
	assert.deepEqual(r.stamps, ['1', '1', '2', '2', '3', '3', '4', '4', '5', '5'])
	// fix1758 amendment: same shared-series spend as the strike
	// path — both caps exhaust before the later threshold
	// multiples, so resets land at failures 3, 6 and 9 only.
	assert.equal(r.resets, 3)
	assert.deepEqual(r.deadLetters, ['messages/recovery-receipt-limit', 'messages/recovery-receipt-limit'])
	assert.equal(r.escalations, 6)
})

test('fix1248 control: load-phase failures keep their existing receipt path', async () => {
	const r = await runFailures(async () => { throw err('no-session') }, 'F1248C1', 8)
	assert.equal(r.receipts, 5)
	assert.deepEqual(r.stamps, ['1', '2', '3', '4', '5'])
	assert.equal(r.resets, 0)
	// The load-phase cap (HB-1038 add. 10) already dead-lettered
	// with this code before fix1248; the control pins that the
	// load-phase path is unchanged.
	assert.deepEqual(r.deadLetters, ['messages/recovery-receipt-limit'])
})
