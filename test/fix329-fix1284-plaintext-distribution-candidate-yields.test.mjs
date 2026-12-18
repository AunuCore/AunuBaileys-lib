// fix1284 (HB-609 addendum 127): a plaintext
// sender-key-distribution enc candidate returned from
// the whole stanza handler — a genuine ciphertext
// candidate behind it was never tried, although the
// enc-candidate iteration (addendum 125) exists exactly
// so a broken first enc does not shadow a genuine
// second one. The distribution candidate is now a
// candidate failure: it yields, and its rejection
// verdict stands only when no candidate decrypted.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const err = (suffix) => new SignalError(suffix, suffix, {})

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
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined,
	...over
})

const groupStanza = (id, content, participant = PEER) => ({ tag: 'message', attrs: { from: GROUP, participant, id, type: 'text' }, content })
const enc = (type, body, extra = {}) => ({ tag: 'enc', attrs: { type, ...extra }, content: body })

test('fix1284: a plaintext distribution candidate yields to the genuine ciphertext behind it', async () => {
	const bodies = []
	const signal = baseSignal({
		decryptFromGroup: async (_g, _p, body) => {
			bodies.push(body[0])
			if (body[0] === 7) return buildMessageProto({ text: 'halo grup' })
			throw err('no-sender-key')
		}
	})
	const h = makeSvc(signal)
	try {
		const distributionPlain = buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([5, 5, 5]) } })
		const result = await h.inject(groupStanza('F1284T', [enc('skmsg', distributionPlain), enc('skmsg', new Uint8Array([7]))]))
		assert.notEqual(result, ACK_DECLINED)
		assert.equal(h.events.upserts.length, 1, 'the genuine second candidate must decrypt and commit')
		assert.deepEqual(bodies, [7])
		assert.equal(
			h.events.decryptFailure.filter((e) => e.code === 'messages/plaintext-distribution-rejected').length,
			0,
			'no rejection verdict stands once a candidate decrypted'
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1284: a lone plaintext distribution still takes the rejection verdict', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => {
			throw err('no-sender-key')
		}
	})
	const h = makeSvc(signal)
	try {
		const distributionPlain = buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([5, 5, 5]) } })
		await h.inject(groupStanza('F1284C', [enc('skmsg', distributionPlain)]))
		assert.equal(h.events.upserts.length, 0)
		assert.ok(
			h.events.decryptFailure.some((e) => e.code === 'messages/plaintext-distribution-rejected'),
			`expected the rejection verdict, saw ${JSON.stringify(h.events.decryptFailure.map((e) => e.code))}`
		)
	} finally {
		h.svc.dispose()
	}
})

test('fix1284: distribution plus a failing ciphertext keeps the rejection verdict (no candidate decrypted)', async () => {
	const signal = baseSignal({
		decryptFromGroup: async () => {
			throw err('no-sender-key')
		}
	})
	const h = makeSvc(signal)
	try {
		const distributionPlain = buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([5, 5, 5]) } })
		await h.inject(groupStanza('F1284C2', [enc('skmsg', distributionPlain), enc('skmsg', new Uint8Array([9]))]))
		assert.equal(h.events.upserts.length, 0)
		assert.ok(
			h.events.decryptFailure.some((e) => e.code === 'messages/plaintext-distribution-rejected'),
			`expected the rejection verdict to stand, saw ${JSON.stringify(h.events.decryptFailure.map((e) => e.code))}`
		)
	} finally {
		h.svc.dispose()
	}
})
