// fix311-1743 — HB-549 addendum 21: the raw-form branch opened
// the legacy/unqualified consultation only on state-absent and
// decrypt-failed verdicts. A corrupt raw verdict (decided at
// load, before key material is touched) closed the gate, so a
// healthy legacy slot was never tried. Corrupt verdicts now open
// it, mirroring the canonical-arrival branch. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'
const LID = '999888@lid'
const err = (s) => new SignalError(s, s, {})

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

const linkedIdentity = {
	pnFor: (jid) => (jid.endsWith('@lid') ? PEER : undefined),
	lidFor: (jid) => (jid === PEER ? LID : undefined),
	linkAltClaim: () => false
}

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const port = {
		signal,
		identity: linkedIdentity,
		sendNode: () => {},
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
	return { svc, events, inject }
}

const groupStanza = (id, participant) => ({
	tag: 'message',
	attrs: { from: GROUP, participant, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([7]) }]
})

const dmStanza = (id, from) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([7]) }]
})

test('fix1743: raw corrupt-sender-key-state still consults the legacy slot (group)', async () => {
	const tried = []
	const signal = baseSignal({
		decryptFromGroup: async (_g, slot) => {
			tried.push(slot)
			if (slot === '628222.1') return buildMessageProto({ text: 'halo grup' })
			if (slot === 'lid-999888.5' || slot === '999888.5') throw err('corrupt-sender-key-state')
			throw err('no-sender-key')
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(groupStanza('K1743-G', '999888:5@lid'))
		assert.ok(tried.includes('628222.1'), `the legacy slot is consulted after a raw corrupt verdict (tried ${tried})`)
		assert.equal(h.events.upserts.length, 1, 'the message decrypts through the legacy slot')
		assert.deepEqual(h.events.decryptFailure, [], 'no strike against the healthy slot')
	} finally {
		h.svc.dispose()
	}
})

test('fix1743: raw corrupt-session still consults the legacy slot (1:1)', async () => {
	const tried = []
	const signal = baseSignal({
		decryptFromPeer: async (slot) => {
			tried.push(slot)
			if (slot === '628222.1') return buildMessageProto({ text: 'halo dm' })
			if (slot === 'lid-999888.5' || slot === '999888.5') throw err('corrupt-session')
			throw err('no-session')
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(dmStanza('K1743-D', '999888:5@lid'))
		assert.ok(tried.includes('628222.1'), `the legacy slot is consulted after a raw corrupt-session verdict (tried ${tried})`)
		assert.equal(h.events.upserts.length, 1, 'the message decrypts through the legacy slot')
		assert.deepEqual(h.events.decryptFailure, [], 'no strike against the healthy slot')
	} finally {
		h.svc.dispose()
	}
})
