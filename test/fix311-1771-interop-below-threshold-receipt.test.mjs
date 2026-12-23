// fix311-1771 — HB-609 addendum 153: the below-threshold
// bundled retry receipt (fix1758) was scoped by
// isDirectChatAddress to PN/LID only. An interop peer holds a
// real 1:1 session, so its diverged-chain failure acked away
// silently exactly like the pre-fix1758 DM loss. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const INTEROP = '7-628222@interop'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const ME = '628111@s.whatsapp.net'
const err = (s) => new SignalError(s, s, {})

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { escalation: [] }
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
	const handlers = new Map()
	const sent = []
	let resets = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => { throw err('decrypt-failed') },
		decryptFromGroup: async () => { throw err('decrypt-failed') },
		processGroupDistribution: async () => {},
		resetPeer: async () => { resets += 1 },
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
			preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
		registrationId: async () => 42,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => sent.push(n),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
	}
	return { svc, events, sent, inject, resets: () => resets }
}

const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')

test('fix1771: first interop decrypt failure draws a bundled retry receipt, no reset', async () => {
	const h = makeSvc()
	try {
		await h.inject({
			tag: 'message',
			attrs: { from: INTEROP, id: 'K1771-I', type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
		})
		const receipts = retryReceipts(h.sent)
		assert.equal(receipts.length, 1, 'one bundled retry receipt for the interop peer')
		assert.equal(receipts[0].attrs.to, INTEROP)
		assert.equal(receipts[0].attrs.id, 'K1771-I')
		assert.equal(h.resets(), 0, 'no session reset below the threshold')
		assert.equal(h.events.escalation.length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1771 control: PN peer still draws the receipt; group still draws none', async () => {
	const h = makeSvc()
	try {
		await h.inject({
			tag: 'message',
			attrs: { from: PEER, id: 'K1771-P', type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
		})
		assert.equal(retryReceipts(h.sent).length, 1)
		await h.inject({
			tag: 'message',
			attrs: { from: GROUP, participant: PEER, id: 'K1771-G', type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([7]) }]
		})
		assert.equal(retryReceipts(h.sent).length, 1, 'group channel keeps its threshold-only surface')
	} finally {
		h.svc.dispose()
	}
})
