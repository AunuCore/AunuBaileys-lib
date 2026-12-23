// fix311-1768 — HB-549 addendum 22: the receive fallback walk
// consulted only the canonical legacy slot. A pre-per-device
// session living in the linked alternate form's legacy slot
// (qualified lid-<digits>.1 or pre-qualification <digits>.1)
// was never tried, so the message was lost and struck against
// the healthy canonical slot. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const LID = '999888@lid'
const ME = '628111@s.whatsapp.net'
const err = (s) => new SignalError(s, s, {})

const makeSvc = (healthySlot, tried) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (slot) => {
			tried.push(slot)
			if (slot === healthySlot) return buildMessageProto({ text: 'halo' })
			throw err('no-session')
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: {
			pnFor: (jid) => (jid.endsWith('@lid') ? PEER : undefined),
			lidFor: (jid) => (jid === PEER ? LID : undefined),
			linkAltClaim: () => false
		},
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
	const inject = async (from, id) => {
		const stanza = {
			tag: 'message',
			attrs: { from, id, type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([7]) }]
		}
		for (const h of [...(handlers.get('message') ?? [])]) await h(stanza)
	}
	return { svc, events, inject }
}

for (const healthySlot of ['lid-999888.1', '999888.1']) {
	test(`fix1768: alternate-form legacy slot ${healthySlot} decrypts a LID-arriving message`, async () => {
		const tried = []
		const h = makeSvc(healthySlot, tried)
		try {
			await h.inject(LID, `K1768-${healthySlot}`)
			assert.ok(tried.includes(healthySlot), `the alternate legacy slot is consulted (tried ${tried})`)
			assert.equal(h.events.upserts.length, 1, 'the message commits through the alternate legacy slot')
			assert.deepEqual(h.events.decryptFailure, [], 'no strike against the healthy session')
		} finally {
			h.svc.dispose()
		}
	})
}

test('fix1768: alternate-form legacy slot decrypts a canonical-arriving message', async () => {
	const tried = []
	const h = makeSvc('lid-999888.1', tried)
	try {
		await h.inject(PEER, 'K1768-CANON')
		assert.ok(tried.includes('lid-999888.1'), `the alternate legacy slot is consulted (tried ${tried})`)
		assert.equal(h.events.upserts.length, 1)
		assert.deepEqual(h.events.decryptFailure, [])
	} finally {
		h.svc.dispose()
	}
})

test('fix1768 control: canonical legacy slot still decrypts', async () => {
	const tried = []
	const h = makeSvc('628222.1', tried)
	try {
		await h.inject(LID, 'K1768-CTRL')
		assert.equal(h.events.upserts.length, 1)
		assert.deepEqual(h.events.decryptFailure, [])
	} finally {
		h.svc.dispose()
	}
})
