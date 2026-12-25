// fix3535-participant-alt-decrypt-fallback.test.mjs —
// fix3535 (production case, 2026-12-25): a 1:1 DM arrived
// addressed to the peer's LID form while the only session
// sat in the peer's phone-number slot and the identity map
// did not know the LID<->PN link yet. Canonicalisation
// before decryption uses only mappings known before the
// stanza, and the participant_alt link was learned only
// after a successful decryption — so the stanza failed
// signal/no-session forever, even though it carried
// participant_alt naming the very form whose slot held
// the session. The bundled retry receipt could not heal
// it: the re-send arrived LID-addressed and hit the same
// gap. The 1:1 fallback walk now consults the
// participant_alt slot on a state-absent verdict, under
// the same pin gate as every other fallback slot, and a
// success there learns the link (the decryption is the
// cryptographic proof of the pair).

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PEER_PN = '628222@s.whatsapp.net'
const PEER_LID = '111222333444555@lid'
const PEER_LID_DEVICE = '111222333444555:0@lid'
const OTHER_LID = '999888777666555@lid'
const GROUP = '120363000000000000@g.us'
const PN_SLOT = '628222.0'
const LID_SLOT = 'lid-111222333444555.0'

const err = (suffix) => new SignalError(suffix, suffix)

// sessions: slots peerSessionInfo reports as holding a
// session (the pin gate's evidence). decryptable: slots
// whose decrypt succeeds; every other slot throws
// throwCode (or throwFor(peerId) when given). A pkmsg
// succeeding in a sessionless slot records a pin, the
// TOFU write the pin gate exists to prevent.
const makeSvc = ({ sessions = new Set(), decryptable = new Set(), throwCode = 'no-session', throwFor } = {}) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [], mappingUpdates: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('lid-mapping.update', ({ mappings }) => events.mappingUpdates.push(...mappings))
	const attempts = []
	const pins = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (peerId, kind) => {
			attempts.push(peerId)
			if (decryptable.has(peerId)) {
				if (kind === 'pkmsg' && !sessions.has(peerId)) {
					pins.push(peerId)
				}

				return buildMessageProto({ text: 'halo' })
			}

			throw err(throwFor ? throwFor(peerId) : throwCode)
		},
		decryptFromGroup: async () => { throw err('no-sender-key') },
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
			preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
		registrationId: async () => 42,
		peerSessionInfo: async (peerId) => (sessions.has(peerId) ? { registrationId: 4242, baseKey: 'base-key' } : undefined)
	}
	const identity = new IdentityMap()
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity,
		sendNode: (n) => { sent.push(n) },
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

	return { svc, events, sent, inject, identity, attempts, pins }
}

const dmStanza = (id, from, participantAlt, encType = 'msg') => ({
	tag: 'message',
	attrs: { from, id, type: 'text', ...(participantAlt === undefined ? {} : { participant_alt: participantAlt }) },
	content: [{ tag: 'enc', attrs: { type: encType }, content: new Uint8Array([3]) }]
})
const retryReceipts = (sent) => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')

test('fix3535: LID-addressed DM decrypts in the participant_alt PN slot when the link is unknown', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		assert.equal(h.identity.pnFor(PEER_LID), undefined, 'identity map starts empty')
		await h.inject(dmStanza('F3535A', PEER_LID_DEVICE, PEER_PN))
		assert.equal(h.events.upserts.length, 1, 'message committed')
		assert.equal(h.events.upserts[0].message.id, 'F3535A')
		assert.equal(h.events.upserts[0].message.content.text, 'halo')
		assert.equal(h.events.decryptFailure.length, 0, 'no decrypt failure')
		assert.ok(h.attempts.includes(PN_SLOT), 'the participant_alt slot was consulted')
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned from the successful decrypt')
		assert.equal(h.identity.lidFor(PEER_PN), PEER_LID)
		assert.deepEqual(h.events.mappingUpdates, [{ lid: PEER_LID_DEVICE, pn: PEER_PN }], 'exactly one mapping update, naming the stanza forms as the post-decrypt claim does')
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: PN-addressed DM decrypts in the participant_alt LID slot when the link is unknown', async () => {
	const h = makeSvc({ sessions: new Set([LID_SLOT]), decryptable: new Set([LID_SLOT]) })
	try {
		await h.inject(dmStanza('F3535B', PEER_PN, PEER_LID))
		assert.equal(h.events.upserts.length, 1, 'message committed')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.ok(h.attempts.includes(LID_SLOT), 'the participant_alt slot was consulted')
		assert.equal(h.identity.lidFor(PEER_PN), PEER_LID, 'link learned')
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN)
		assert.deepEqual(h.events.mappingUpdates, [{ lid: PEER_LID, pn: PEER_PN }])
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: a pkmsg decrypts in the participant_alt slot that already holds a session', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('F3535C', PEER_LID_DEVICE, PEER_PN, 'pkmsg'))
		assert.equal(h.events.upserts.length, 1, 'message committed')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.deepEqual(h.pins, [], 'no fresh pin: the slot already held its session')
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned')
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: a corrupt-session canonical verdict also consults the participant_alt slot', async () => {
	const h = makeSvc({
		sessions: new Set([PN_SLOT]),
		decryptable: new Set([PN_SLOT]),
		throwFor: (peerId) => (peerId === LID_SLOT ? 'corrupt-session' : 'no-session')
	})
	try {
		await h.inject(dmStanza('F3535D', PEER_LID_DEVICE, PEER_PN))
		assert.equal(h.events.upserts.length, 1, 'message committed')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned')
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: participant_alt naming a form without a session keeps the no-session verdict and retry receipt', async () => {
	const h = makeSvc()
	try {
		await h.inject(dmStanza('F3535E', PEER_LID_DEVICE, PEER_PN))
		assert.equal(h.events.upserts.length, 0, 'nothing committed')
		assert.ok(h.attempts.includes(PN_SLOT), 'the participant_alt slot was consulted and proved absent too')
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].code, 'signal/no-session')
		assert.equal(retryReceipts(h.sent).length, 1, 'load-phase bundled retry receipt still sent')
		assert.equal(h.identity.pnFor(PEER_LID), undefined, 'no link learned from a failed decrypt')
		assert.deepEqual(h.events.mappingUpdates, [])
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: the pin gate refuses a pkmsg in a sessionless participant_alt slot', async () => {
	// The alt slot would answer a pkmsg by building a fresh
	// session and TOFU-pinning the envelope identity under
	// the unverified participant_alt form. The gate must
	// keep the attempt from ever happening.
	const h = makeSvc({ decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('F3535F', PEER_LID_DEVICE, PEER_PN, 'pkmsg'))
		assert.equal(h.events.upserts.length, 0, 'nothing committed')
		assert.ok(!h.attempts.includes(PN_SLOT), 'the sessionless alt slot was never attempted')
		assert.deepEqual(h.pins, [], 'no pin minted under the participant_alt form')
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].code, 'signal/no-session')
		assert.equal(retryReceipts(h.sent).length, 1, 'load-phase bundled retry receipt still sent')
		assert.equal(h.identity.pnFor(PEER_LID), undefined, 'no link learned')
		assert.deepEqual(h.events.mappingUpdates, [])
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: a refused link claim still commits the alt-slot decrypt, without a mapping update', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		h.identity.link(PEER_PN, OTHER_LID)
		await h.inject(dmStanza('F3535G', PEER_LID_DEVICE, PEER_PN))
		assert.equal(h.events.upserts.length, 1, 'message committed')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.equal(h.identity.lidFor(PEER_PN), OTHER_LID, 'the established mapping was not displaced')
		assert.equal(h.identity.pnFor(PEER_LID), undefined, 'the refused claim recorded nothing')
		assert.deepEqual(h.events.mappingUpdates, [], 'a refused claim is not announced')
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: a liveness failure in the participant_alt slot stays the verdict', async () => {
	const h = makeSvc({
		sessions: new Set([PN_SLOT]),
		throwFor: (peerId) => (peerId === PN_SLOT ? 'lock-timeout' : 'no-session')
	})
	try {
		await h.inject(dmStanza('F3535H', PEER_LID_DEVICE, PEER_PN))
		assert.equal(h.events.upserts.length, 0, 'nothing committed')
		assert.ok(h.attempts.includes(PN_SLOT), 'the participant_alt slot was consulted')
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].code, 'signal/lock-timeout', 'the timeout is not swallowed into no-session')
		assert.equal(h.identity.pnFor(PEER_LID), undefined, 'no link learned')
	} finally {
		h.svc.dispose()
	}
})

test('fix3535: group stanzas never consult the participant_alt peer slot', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject({
			tag: 'message',
			attrs: { from: GROUP, participant: PEER_LID, participant_alt: PEER_PN, id: 'F3535I', type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([7]) }]
		})
		assert.equal(h.events.upserts.length, 0, 'nothing committed')
		assert.deepEqual(h.attempts, [], 'no 1:1 peer decrypt was attempted for a group stanza')
	} finally {
		h.svc.dispose()
	}
})
