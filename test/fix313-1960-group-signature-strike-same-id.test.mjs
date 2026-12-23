// fix1960 (HB-609 addendum 160): one group message failing
// signature verification redelivered under its decline
// budget counted as a fresh consecutive failure every time
// — the third delivery of one id escalated the channel.
// The run no longer advances for the same id; the decline
// budget and its dead letter are untouched. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { decryptFailure: [], escalation: [], deadLetters: [] }
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => events.escalation.push(p))
	bus.on('messages.dead-letter', (p) => events.deadLetters.push(p))
	const handlers = new Map()
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => {
			throw new SignalError('invalid-ciphertext', 'group ciphertext signature does not verify', {})
		},
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => undefined,
		identityKeyPair: async () => undefined,
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => {
				handlers.get(tag).delete(handler)
			}
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60 })
	svc.start()
	const inject = (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = h(stanza)
		return result
	}
	return { svc, events, inject }
}

const groupStanza = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, participant: PEER, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([7]) }]
})

test('fix1960: three redeliveries of one id never escalate; the decline budget still dead-letters', async () => {
	const h = makeSvc()
	try {
		for (let i = 0; i < 3; i += 1) await h.inject(groupStanza('G1'))
		assert.equal(h.events.decryptFailure.length, 3, 'the failure event still fires per redelivery')
		assert.equal(h.events.escalation.length, 0, 'the same id is not three consecutive failures')
		assert.equal(h.events.deadLetters.length, 1, 'the per-message decline budget is untouched')
	} finally {
		h.svc.dispose()
	}
})

test('fix1960 control: three distinct ids still escalate', async () => {
	const h = makeSvc()
	try {
		for (const id of ['G1', 'G2', 'G3']) await h.inject(groupStanza(id))
		assert.equal(h.events.escalation.length, 1)
		assert.equal(h.events.deadLetters.length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('fix1960: a same-id redelivery after distinct failures does not cross the threshold', async () => {
	const h = makeSvc()
	try {
		await h.inject(groupStanza('G1'))
		await h.inject(groupStanza('G2'))
		await h.inject(groupStanza('G2'))
		assert.equal(h.events.escalation.length, 0, 'the repeated id is not the third strike')
		await h.inject(groupStanza('G3'))
		assert.equal(h.events.escalation.length, 1, 'a third distinct id crosses')
	} finally {
		h.svc.dispose()
	}
})
