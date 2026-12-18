// fix1290 (HB-1038 addendum 14): the
// recoveryReceiptExhausted mark survived a successful
// decrypt — the stamp was deleted but the mark was
// not — so a later failure series for the same message
// found the mark still standing and its dead letter
// (and, through the tier-2 eviction record, its
// escalation) was suppressed. The mark now clears
// with the stamp it belongs to.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const err = (suffix) => new SignalError(suffix, suffix, {})
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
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
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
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
	ownPreKeyBundle: async () => goodBundle(),
	identityKeyPair: async () => ({ publicKey: pub(12) }),
	registrationId: async () => 4242,
	peerSessionInfo: async () => undefined,
	...over
})

const msgStanza = (id, content) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content })
const enc = (type, body, extra = {}) => ({ tag: 'enc', attrs: { type, ...extra }, content: body })
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')

// One failure series: redeliver the same id until the retry-receipt budget is spent.
const runSeries = async (h, id) => {
	for (let i = 0; i < 10; i += 1) {
		await h.inject(msgStanza(id, [enc('msg', new Uint8Array([9]))]))
	}
}

test('fix1290: a success between two failure series lets the second series dead-letter again', async () => {
	let mode = 'fail'
	const signal = baseSignal({
		decryptFromPeer: async () => {
			if (mode === 'fail') throw err('no-session')
			// decrypt succeeds but the plaintext does not
			// parse: the success accounting deletes the
			// stamp (and, with fix1290, the exhausted
			// mark) without committing the id, so the
			// same id can fail again afterwards — a
			// committed success would dedup the second
			// series away before any decrypt.
			return new Uint8Array([0xff, 0xff, 0xff])
		}
	})
	const h = makeSvc(signal)
	try {
		await runSeries(h, 'F1290T')
		const deadAfterPrior = h.svc.deadLetters().length
		const receiptsAfterPrior = retryReceipts(h.sent).length
		assert.ok(deadAfterPrior >= 1, 'the first series exhausts and dead-letters')
		// a delivery finally decrypts (its plaintext is garbage, so nothing commits)
		mode = 'ok'
		await h.inject(msgStanza('F1290T', [enc('msg', new Uint8Array([9]))]))
		assert.equal(h.events.upserts.length, 0)
		assert.ok(h.events.decryptFailure.some((e) => e.code === 'session/bad-protobuf'), 'the intervening delivery took the parse verdict')
		// a fresh failure series for the same id (a re-encrypted redelivery that now fails)
		mode = 'fail'
		await runSeries(h, 'F1290T')
		assert.ok(
			h.svc.deadLetters().length > deadAfterPrior,
			`the second series must dead-letter again, saw dead=${h.svc.deadLetters().length} after prior=${deadAfterPrior}`
		)
		assert.ok(
			retryReceipts(h.sent).length > receiptsAfterPrior,
			'the second series must spend retry receipts again'
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1290: two series with no success between them still dead-letter once (control)', async () => {
	const signal = baseSignal({
		decryptFromPeer: async () => {
			throw err('no-session')
		}
	})
	const h = makeSvc(signal)
	try {
		await runSeries(h, 'F1290C')
		const deadAfterFirst = h.svc.deadLetters().length
		await runSeries(h, 'F1290C')
		assert.equal(h.svc.deadLetters().length, deadAfterFirst, 'without an intervening success the exhausted mark keeps suppressing duplicates')
	} finally {
		h.svc.dispose()
	}
})
