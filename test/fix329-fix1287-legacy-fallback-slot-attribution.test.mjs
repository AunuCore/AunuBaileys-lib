// fix1287 (HB-1045 addendum 5): the legacy-slot
// fallback's re-attribution sat after the return, so
// it never ran — a distribution decrypted under the
// legacy slot was filed under the canonical slot, and
// the next genuine group message found no sender key
// where its distribution had landed. The unqualified
// fallback arm carried the same dead assignment. Both
// arms now capture the result, attribute, then return.
//
// The distribution rides a 1:1 stanza, the only form
// whose distributions are processed (HB-736 addendum
// 1: a group-carried distribution commits as ordinary
// content and is never filed). The fallback arms are
// shared by the peer decrypt, so the 1:1 vehicle
// exercises the same attribution the group vehicle
// could not reach.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const err = (suffix) => new SignalError(suffix, suffix, {})

const makeSvc = (signal, identity) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: identity ?? { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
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

const peerStanza = (id, from, content) => ({ tag: 'message', attrs: { from, id, type: 'text' }, content })
const groupStanza = (id, content, participant) => ({ tag: 'message', attrs: { from: GROUP, participant, id, type: 'text' }, content })
const enc = (type, body, extra = {}) => ({ tag: 'enc', attrs: { type, ...extra }, content: body })
const distribution = () => buildMessageProto({ senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([5, 5, 5]) } })

test('fix1287: a distribution decrypted under the legacy slot is filed under that slot', async () => {
	const distCalls = []
	const signal = baseSignal({
		decryptFromPeer: async (senderPeerId, _t, body) => {
			if (senderPeerId === '628222.1') {
				return distribution()
			}
			throw err('no-session')
		},
		decryptFromGroup: async (_g, senderPeerId, body) => {
			if (body[0] === 5) return buildMessageProto({ text: 'halo grup' })
			throw err('no-sender-key')
		},
		processGroupDistribution: async (g, senderPeerId) => {
			distCalls.push(`${g}|${senderPeerId}`)
		}
	})
	const identity = {
		pnFor: (jid) => (jid.endsWith('@lid') ? PEER : undefined),
		lidFor: (jid) => (jid === PEER ? '999888@lid' : undefined),
		linkAltClaim: () => false
	}
	const h = makeSvc(signal, identity)
	try {
		// the stanza arrives under the linked LID form; the
		// canonical slot (628222.5) and the raw LID slot
		// (lid-999888.5) hold no session, the legacy slot
		// (628222.1) decrypts the distribution
		await h.inject(peerStanza('F1287T', '999888:5@lid', [enc('msg', new Uint8Array([3]))]))
		assert.deepEqual(distCalls, [`${GROUP}|628222.1`], `the distribution must file under the legacy slot that decrypted it, saw ${JSON.stringify(distCalls)}`)
		// the follow-up genuine group message finds its key where the distribution landed
		await h.inject(groupStanza('F1287T2', [enc('skmsg', new Uint8Array([5]))], '999888:5@lid'))
		assert.equal(h.events.upserts.filter((u) => u.message.chatId === GROUP).length, 1, 'the group message commits under the distribution')
	} finally {
		h.svc.dispose()
	}
})

test('fix1287: a distribution decrypted under the unqualified slot is filed under that slot', async () => {
	const distCalls = []
	const signal = baseSignal({
		decryptFromPeer: async (senderPeerId) => {
			if (senderPeerId === '999888.5') {
				return distribution()
			}
			throw err('no-session')
		},
		processGroupDistribution: async (g, senderPeerId) => {
			distCalls.push(`${g}|${senderPeerId}`)
		}
	})
	const h = makeSvc(signal)
	try {
		// an unlinked LID sender: the qualified slot
		// (lid-999888.5) holds no session, the
		// pre-qualification slot (999888.5) decrypts
		await h.inject(peerStanza('F1287U', '999888:5@lid', [enc('msg', new Uint8Array([3]))]))
		assert.deepEqual(distCalls, [`${GROUP}|999888.5`], `the distribution must file under the unqualified slot that decrypted it, saw ${JSON.stringify(distCalls)}`)
	} finally {
		h.svc.dispose()
	}
})

test('fix1287: a distribution decrypted under the primary slot keeps its attribution (control)', async () => {
	const distCalls = []
	const signal = baseSignal({
		decryptFromPeer: async (senderPeerId) => {
			if (senderPeerId === '628222.5') {
				return distribution()
			}
			throw err('no-session')
		},
		processGroupDistribution: async (g, senderPeerId) => {
			distCalls.push(`${g}|${senderPeerId}`)
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(peerStanza('F1287C', '628222:5@s.whatsapp.net', [enc('msg', new Uint8Array([3]))]))
		assert.deepEqual(distCalls, [`${GROUP}|628222.5`])
	} finally {
		h.svc.dispose()
	}
})
