// fix310-1677-legacy-slot-after-raw-decrypt-failed.test.mjs
// HB-549 addendum 20 (fix1677, batch 3.1.0 item 9): the raw-form
// branch consulted the unqualified and legacy slots only after a
// raw state-absent verdict. A raw slot holding the rotated chain
// answers 'signal/decrypt-failed' for a delayed old-chain message
// whose chain lives in the legacy slot — the legacy slot was
// never tried and the healthy new chain took the strike. The
// canonical-arrival branch already opens on decrypt-failed; the
// raw branch now mirrors it (group arm, and the 1:1 ratchet arm
// under the HB-1039 pin gate).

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

const run = async (participant, rawVerdict) => {
	const tried = []
	const signal = baseSignal({
		decryptFromGroup: async (_g, slot) => {
			tried.push(slot)
			if (slot === '628222.1') return buildMessageProto({ text: 'halo grup' })
			if (slot === 'lid-999888.5' || slot === '999888.5') throw err(rawVerdict)
			throw err('no-sender-key')
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(groupStanza(`KD-${rawVerdict}-${participant}`, participant))
		return { upserts: h.events.upserts.length, tried, failures: h.events.decryptFailure.map((e) => e.code) }
	} finally {
		h.svc.dispose()
	}
}

test('HB-549 addendum 20: raw decrypt-failed still consults the legacy slot (group)', async () => {
	const control = await run('999888:5@lid', 'no-sender-key')
	assert.equal(control.upserts, 1, 'control: raw state-absent recovers through the legacy slot')
	assert.ok(control.tried.includes('628222.1'))

	const treatment = await run('999888:5@lid', 'decrypt-failed')
	assert.ok(treatment.tried.includes('628222.1'), 'treatment: the legacy slot is consulted after a raw decrypt-failed verdict')
	assert.equal(treatment.upserts, 1, 'treatment: the delayed old-chain message decrypts through the legacy slot')
	assert.deepEqual(treatment.failures, [], 'treatment: no strike is counted against the healthy rotated chain')

	const mirror = await run('628222:5@s.whatsapp.net', 'decrypt-failed')
	assert.equal(mirror.upserts, 1, 'mirror: canonical arrival keeps recovering through the legacy slot')
	assert.ok(mirror.tried.includes('628222.1'))
})
