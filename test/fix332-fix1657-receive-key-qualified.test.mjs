// fix332-fix1657 — batch 3.0.32 item 89 (HB-684 addendum 9,
// run-3080): receiveKeyOf keyed the per-sender receive queue
// on bare digits, so an unlinked LID sender and the PN
// sender sharing its digits serialised in one queue — one
// sender's gated decrypt stalled the other's stanza behind
// the watchdog. The queue key now carries the address class
// (qualifiedSessionName) while linked forms still
// canonicalise through the identity map. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { upserts: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	let releaseGate
	const gate = new Promise((r) => { releaseGate = r })
	let decryptCalls = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			decryptCalls += 1
			if (decryptCalls === 1) await gate
			return buildMessageProto({ text: 'halo' })
		},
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
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, inject, release: () => releaseGate() }
}

const stanza = (from, id) => ({ tag: 'message', attrs: { from, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([9]) }] })
const ackOf = (r) => (r === ACK_DECLINED ? 'DECLINED' : 'ACKED')

const runCase = async (lidFrom, pnFrom) => {
	const h = makeSvc()
	// The service timers are unref'd; a ref'd keepalive keeps
	// the test process alive while the gate holds the first
	// decrypt (try/finally per the suite timer rule).
	const keepalive = setInterval(() => {}, 25)
	try {
		let pnSettled = false
		const pLid = h.inject(stanza(lidFrom, 'F1657-LID'))
		await sleep(50)
		const pPn = h.inject(stanza(pnFrom, 'F1657-PN')).then((r) => { pnSettled = true; return r })
		await sleep(250)
		const pnSettledWhileGated = pnSettled
		h.release()
		const lidAck = ackOf(await pLid)
		const pnAck = ackOf(await pPn)
		return { pnSettledWhileGated, lidAck, pnAck, upserts: h.events.upserts.length }
	} finally {
		clearInterval(keepalive)
		h.svc.dispose()
	}
}

test('fix1657: a PN sender sharing an unlinked LID sender digits is not queued behind it', async () => {
	const { pnSettledWhileGated, lidAck, pnAck, upserts } = await runCase('628222@lid', '628222@s.whatsapp.net')
	assert.equal(pnSettledWhileGated, true, 'the PN stanza must settle while the LID decrypt is gated')
	assert.equal(lidAck, 'ACKED')
	assert.equal(pnAck, 'ACKED')
	assert.equal(upserts, 2)
})

test('fix1657 control: different digits serialise apart the same way', async () => {
	const { pnSettledWhileGated, lidAck, pnAck, upserts } = await runCase('628222@lid', '628333@s.whatsapp.net')
	assert.equal(pnSettledWhileGated, true)
	assert.equal(lidAck, 'ACKED')
	assert.equal(pnAck, 'ACKED')
	assert.equal(upserts, 2)
})
