// fix332-fix1656 — batch 3.0.32 item 88 (HB-1043 addendum 54,
// run-3080): the edit path awaited the provider's
// loadMessageSecret with no time bound — a never-settling
// load hung the edit stanza past every bound and leaked the
// sender's receive queue behind the watchdog. The load now
// runs under the service bound and expiry degrades to the
// record's own secret like any read failure. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const makeSvc = (signalOver) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (_peer, _type, body) => {
			if (body[0] === 2) {
				return buildMessageProto({
					secretEncryptedMessage: {
						targetMessageKey: { id: 'ORIG1', chat: PEER },
						encPayload: new Uint8Array([5, 5, 5]),
						encIv: new Uint8Array(12).fill(1),
						secretEncType: 2
					}
				})
			}
			return buildMessageProto({ text: 'asli' })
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
		peerSessionInfo: async () => undefined,
		...signalOver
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
	return { svc, events, sent, inject }
}

const stanza = (id, marker) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([marker]) }] })
const ackOf = (r) => (r === ACK_DECLINED ? 'DECLINED' : 'ACKED')

test('fix1656: a never-settling secret load settles the edit stanza at the bound', async () => {
	let secretCalls = 0
	const h = makeSvc({ loadMessageSecret: () => { secretCalls += 1; return new Promise(() => {}) } })
	// Ref'd keepalive: the service timers are unref'd and the
	// bare gate promise would let the process drain first.
	const keepalive = setInterval(() => {}, 25)
	try {
		await h.inject(stanza('ORIG1', 1))
		let settled = false
		const edit = h.inject(stanza('EDIT1', 2)).then(() => { settled = true }, () => { settled = true })
		await sleep(600)
		assert.equal(settled, true, 'the edit stanza must settle at the service bound, not hang')
		assert.ok(secretCalls >= 1)
		await edit
		const next = ackOf(await Promise.race([h.inject(stanza('NEXT1', 1)), sleep(3000).then(() => 'TIMEOUT')]))
		assert.equal(next, 'ACKED', 'the next stanza processes without watchdog pileup')
	} finally {
		clearInterval(keepalive)
		h.svc.dispose()
	}
})

test('fix1656 control: a settling secret load processes the edit at once', async () => {
	const h = makeSvc({ loadMessageSecret: async () => undefined })
	const keepalive = setInterval(() => {}, 25)
	try {
		await h.inject(stanza('ORIG1', 1))
		let settled = false
		const edit = h.inject(stanza('EDIT1', 2)).then((r) => { settled = true; return r })
		const ack = ackOf(await edit)
		assert.equal(settled, true)
		assert.equal(ack, 'ACKED')
		const next = ackOf(await h.inject(stanza('NEXT1', 1)))
		assert.equal(next, 'ACKED')
	} finally {
		clearInterval(keepalive)
		h.svc.dispose()
	}
})
