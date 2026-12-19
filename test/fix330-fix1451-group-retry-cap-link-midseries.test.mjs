// fix1451 (HB-555 facet 4): the group retry-receipt
// cap split when a LID<->PN link was learned
// mid-series — receipts before the link spent the
// cap under the `lid-` name and receipts after it
// opened a second cap under the PN name (ten
// distribution re-sends against a five-unit cap),
// and the group-send reset deleted only the
// canonical key, leaving the pre-link budget
// standing. The charge reads the maximum across
// linked names, writes canonically, and the reset
// deletes every form.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PN_MEMBER = '628222@s.whatsapp.net'
const LID_MEMBER = '628222@lid'
const GROUP = '120363001@g.us'

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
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
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const identity = new IdentityMap()
	const port = {
		signal,
		identity,
		sendNode: (n) => {
			sent.push(n)
		},
		sendNodeTracked: async (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, sent, identity, inject }
}

const groupRetryReceipt = (participant, id) => ({ tag: 'receipt', attrs: { to: GROUP, participant, id, type: 'retry' } })
const distFrames = (sent) => sent.filter((n) => n.tag === 'message' && (n.attrs?.to === LID_MEMBER || n.attrs?.to === PN_MEMBER))

test('fix1451: a link learned mid-series does not open a second group distribution cap', async () => {
	const h = makeSvc()
	try {
		await h.svc.send(GROUP, { text: 'satu' }, { messageId: 'F1451-G1', groupMembers: [LID_MEMBER] })
		assert.equal(distFrames(h.sent).length, 1, 'the initial distribution left')

		for (let i = 0; i < 5; i += 1) {
			await h.inject(groupRetryReceipt(LID_MEMBER, `F1451-R${i}`))
		}
		assert.equal(distFrames(h.sent).length, 6, 'five distribution re-sends answer the LID-form receipts')

		h.identity.link(PN_MEMBER, LID_MEMBER)
		for (let i = 0; i < 3; i += 1) {
			await h.inject(groupRetryReceipt(PN_MEMBER, `F1451-P${i}`))
		}
		assert.equal(distFrames(h.sent).length, 6, 'no further distribution: the PN form reads the spent cap')
		const limits = h.events.retryNotFound.filter((e) => e.reason === 'retry-limit')
		assert.equal(limits.length, 3, 'each PN-form receipt answers retry-limit')
	} finally {
		h.svc.dispose()
	}
})

test('fix1451: the group-send reset clears the pre-link budget under every form', async () => {
	const h = makeSvc()
	try {
		await h.svc.send(GROUP, { text: 'satu' }, { messageId: 'F1451-G2', groupMembers: [LID_MEMBER] })
		for (let i = 0; i < 5; i += 1) {
			await h.inject(groupRetryReceipt(LID_MEMBER, `F1451-S${i}`))
		}
		assert.equal(distFrames(h.sent).length, 6, 'the LID-form cap is spent')

		h.identity.link(PN_MEMBER, LID_MEMBER)
		await h.svc.send(GROUP, { text: 'dua' }, { messageId: 'F1451-G3', groupMembers: [PN_MEMBER] })
		const framesAfterSend = distFrames(h.sent).length

		await h.inject(groupRetryReceipt(LID_MEMBER, 'F1451-S9'))
		assert.equal(distFrames(h.sent).length, framesAfterSend + 1, 'the reset cleared the pre-link budget: the LID-form receipt is answered again')
	} finally {
		h.svc.dispose()
	}
})
