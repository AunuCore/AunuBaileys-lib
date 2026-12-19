// fix332-fix1658 — batch 3.0.32 item 90 (HB-1043 addendum 55,
// run-3080): injectRetryBundle awaited processPeerBundle
// with no time bound — a never-settling injection parked
// the retry hop past its abandonment, every redelivery
// stacked another hanging injection, the counted budget
// unit was never refunded and no re-send ever left. Both
// injections now run under the service bound and expiry
// answers the ordinary injection failure. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const A = '628111000001@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const makeSvc = (bundleImpl) => {
	const bus = new TypedBus()
	const events = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	let bundleCalls = 0
	let bundleSettled = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (...args) => { bundleCalls += 1; const r = await bundleImpl(...args); bundleSettled += 1; return r },
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
			preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
		registrationId: async () => 42,
		peerSessionInfo: async () => undefined
	}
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
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 50 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, inject, stats: () => ({ bundleCalls, bundleSettled }) }
}

const key33 = (fill) => { const b = new Uint8Array(33).fill(fill); b[0] = 5; return b }
const bundleReceipt = () => ({
	tag: 'receipt',
	attrs: { from: A, id: 'BI1', type: 'retry' },
	content: [
		{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 3, 231]) },
		{
			tag: 'keys',
			attrs: {},
			content: [
				{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
				{ tag: 'identity', attrs: {}, content: key33(9) },
				{
					tag: 'skey',
					attrs: {},
					content: [
						{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 7]) },
						{ tag: 'value', attrs: {}, content: key33(4) },
						{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(6) }
					]
				}
			]
		}
	]
})
const ackOf = (r) => (r === ACK_DECLINED ? 'DECLINED' : 'ACKED')
const messageFrames = (sent) => sent.filter((n) => n.tag === 'message').length

test('fix1658: a never-settling bundle injection settles every retry handler at the bound', async () => {
	const h = makeSvc(() => new Promise(() => {}))
	const keepalive = setInterval(() => {}, 25)
	try {
		await h.svc.send(A, { text: 'halo' }, { messageId: 'BI1' })
		const framesBefore = messageFrames(h.sent)
		let settledHandlers = 0
		for (let i = 0; i < 3; i++) {
			const result = await Promise.race([h.inject(bundleReceipt()), sleep(5000).then(() => 'TIMEOUT')])
			assert.notEqual(result, 'TIMEOUT', `retry handler ${i + 1} must settle at the bound`)
			settledHandlers += 1
			ackOf(result)
		}
		assert.equal(settledHandlers, 3)
		const s = h.stats()
		assert.equal(s.bundleCalls, 3, 'each redelivery attempts one bounded injection')
		assert.ok(messageFrames(h.sent) - framesBefore >= 1, 'the re-send path proceeds after the bounded failure')
	} finally {
		clearInterval(keepalive)
		h.svc.dispose()
	}
})

test('fix1658 control: a settling injection lands and the re-send leaves', async () => {
	const h = makeSvc(async () => {})
	const keepalive = setInterval(() => {}, 25)
	try {
		await h.svc.send(A, { text: 'halo' }, { messageId: 'BI1' })
		const framesBefore = messageFrames(h.sent)
		const ack = ackOf(await h.inject(bundleReceipt()))
		assert.equal(ack, 'ACKED')
		const s = h.stats()
		assert.equal(s.bundleCalls, 1)
		assert.equal(s.bundleSettled, 1)
		assert.equal(messageFrames(h.sent) - framesBefore, 1)
	} finally {
		clearInterval(keepalive)
		h.svc.dispose()
	}
})
