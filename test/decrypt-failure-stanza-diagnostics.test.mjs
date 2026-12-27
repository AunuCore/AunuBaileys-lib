// decrypt-failure-stanza-diagnostics.test.mjs —
// production instrumentation (2026-12-26): the fix3535
// participant_alt fallback shipped in 3.1.10 did not heal
// the production LID DM (same signal/no-session verdict),
// and the failure payload alone cannot say whether the
// stanza carried no alternate-form claim, carried one in a
// form the walk rejects, or named a slot that proved
// absent too. A state-absent 1:1 decrypt failure now
// carries stanza diagnostics (whitelisted addressing
// attrs, every attr name, and what the fallback walk did
// with the claim), and the walk also consults the sibling
// claim spellings participant_pn / participant_lid /
// participant under the identical validation and pin gate.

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
const PN_SLOT = '628222.0'
const LID_SLOT = 'lid-111222333444555.0'

const err = (suffix) => new SignalError(suffix, suffix)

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

const dmStanza = (id, attrs, encType = 'msg') => ({
	tag: 'message',
	attrs: { from: PEER_LID_DEVICE, id, type: 'text', ...attrs },
	content: [{ tag: 'enc', attrs: { type: encType }, content: new Uint8Array([3]) }]
})

test('diagnostics: full addressing attrs ride the no-session failure exactly', async () => {
	const h = makeSvc()
	try {
		await h.inject(dmStanza('DIAG1', {
			participant: PEER_LID_DEVICE,
			participant_alt: PEER_PN,
			addressing_mode: 'lid',
			t: '1700000000',
			notify: 'Owner'
		}))
		assert.equal(h.events.upserts.length, 0)
		assert.equal(h.events.decryptFailure.length, 1)
		const failure = h.events.decryptFailure[0]
		assert.equal(failure.code, 'signal/no-session')
		assert.deepEqual(failure.diagnostics, {
			attrs: {
				from: PEER_LID_DEVICE,
				participant: PEER_LID_DEVICE,
				participant_alt: PEER_PN,
				addressing_mode: 'lid',
				type: 'text'
			},
			attrKeys: ['from', 'id', 'type', 'participant', 'participant_alt', 'addressing_mode', 't', 'notify'],
			altOutcome: `decrypt-failed:signal/no-session:${PN_SLOT}`,
			encType: 'msg',
			senderPeerId: LID_SLOT
		}, 'attrs verbatim, every key named, walk outcome recorded; notify value never rides')
	} finally {
		h.svc.dispose()
	}
})

test('diagnostics: a bare stanza still carries diagnostics naming the absence', async () => {
	// Production 2026-12-26 (3.1.11): the owner DM failed
	// signal/no-session with the plain payload — the stanza
	// carried no addressing attr, so diagnostics was withheld
	// by design and the payload could not distinguish a bare
	// stanza from an instrumentation gap. The absence itself
	// is the evidence and must ride the payload.
	const h = makeSvc()
	try {
		await h.inject(dmStanza('DIAG2', { t: '1700000000' }))
		assert.equal(h.events.decryptFailure.length, 1)
		assert.deepEqual(h.events.decryptFailure[0], {
			chatId: PEER_LID_DEVICE,
			id: 'DIAG2',
			code: 'signal/no-session',
			hidden: false,
			diagnostics: {
				attrs: { from: PEER_LID_DEVICE, type: 'text' },
				attrKeys: ['from', 'id', 'type', 't'],
				altOutcome: 'absent',
				encType: 'msg',
				senderPeerId: LID_SLOT
			}
		}, 'no addressing attr, diagnostics present with altOutcome absent')
	} finally {
		h.svc.dispose()
	}
})

test('diagnostics: a rejected claim form is named in the outcome', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG3', { participant_alt: '628222@c.us', addressing_mode: 'lid' }))
		assert.equal(h.events.upserts.length, 0, 'the c.us form is not consulted as a slot')
		assert.ok(!h.attempts.includes(PN_SLOT))
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].diagnostics.altOutcome, 'rejected-form:participant_alt')
		assert.equal(h.events.decryptFailure[0].diagnostics.attrs.participant_alt, '628222@c.us')
	} finally {
		h.svc.dispose()
	}
})

test('diagnostics: the pin gate refusal is named in the outcome', async () => {
	const h = makeSvc({ decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG4', { participant_alt: PEER_PN }, 'pkmsg'))
		assert.equal(h.events.upserts.length, 0)
		assert.ok(!h.attempts.includes(PN_SLOT), 'sessionless alt slot never attempted')
		assert.deepEqual(h.pins, [])
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].diagnostics.altOutcome, `pin-gate-refused:${PN_SLOT}`)
		assert.equal(h.events.decryptFailure[0].diagnostics.encType, 'pkmsg')
	} finally {
		h.svc.dispose()
	}
})

test('claim sources: participant_pn heals the LID DM under the same gate', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG5', { participant: PEER_LID_DEVICE, participant_pn: PEER_PN, addressing_mode: 'lid' }))
		assert.equal(h.events.upserts.length, 1, 'message committed via the participant_pn slot')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned from the successful decrypt')
	} finally {
		h.svc.dispose()
	}
})

test('claim sources: participant naming the PN form heals the LID DM', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG6', { participant: PEER_PN, addressing_mode: 'lid' }))
		assert.equal(h.events.upserts.length, 1, 'message committed via the participant slot')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned')
	} finally {
		h.svc.dispose()
	}
})

test('diagnostics: corrupt-session carries diagnostics through the strike path', async () => {
	const h = makeSvc({ throwFor: (peerId) => (peerId === LID_SLOT ? 'corrupt-session' : 'no-session') })
	try {
		await h.inject(dmStanza('DIAG7', { participant_alt: PEER_PN, addressing_mode: 'lid' }))
		assert.equal(h.events.upserts.length, 0)
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].code, 'signal/corrupt-session')
		assert.equal(h.events.decryptFailure[0].diagnostics.altOutcome, `decrypt-failed:signal/no-session:${PN_SLOT}`)
		assert.equal(h.events.decryptFailure[0].diagnostics.attrs.addressing_mode, 'lid')
	} finally {
		h.svc.dispose()
	}
})

test('claim sources: sender_pn heals the production-shaped LID DM', async () => {
	// Production 2026-12-26 (3.1.12): the owner DM stanza
	// carried no participant claim at all; attrKeys named
	// sender_pn as the only alternate-form claim. The walk
	// must consult it under the identical gate.
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG8', {
			sts: '1700000000',
			verified_level: 'high',
			notify: 'Owner',
			verified_name: 'Owner',
			sender_pn: PEER_PN,
			t: '1700000000'
		}))
		assert.equal(h.events.upserts.length, 1, 'message committed via the sender_pn slot')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned from the successful decrypt')
		assert.deepEqual(h.pins, [])
	} finally {
		h.svc.dispose()
	}
})

test('claim sources: a bare-digit sender_pn names the PN account', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG9', { sender_pn: '628222', t: '1700000000' }))
		assert.equal(h.events.upserts.length, 1, 'message committed via the bare-digit sender_pn slot')
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned in canonical PN form')
	} finally {
		h.svc.dispose()
	}
})

test('claim sources: a hostile sender_pn form is refused and named', async () => {
	const h = makeSvc({ sessions: new Set([PN_SLOT]), decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG10', { sender_pn: '628222@c.us', t: '1700000000' }))
		assert.equal(h.events.upserts.length, 0, 'the c.us form is not consulted as a slot')
		assert.ok(!h.attempts.includes(PN_SLOT))
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].diagnostics.altOutcome, 'rejected-form:sender_pn')
		assert.equal(h.events.decryptFailure[0].diagnostics.attrs.sender_pn, '628222@c.us')
	} finally {
		h.svc.dispose()
	}
})

test('claim sources: the pin gate refuses a sessionless sender_pn pkmsg slot', async () => {
	const h = makeSvc({ decryptable: new Set([PN_SLOT]) })
	try {
		await h.inject(dmStanza('DIAG11', { sender_pn: PEER_PN, t: '1700000000' }, 'pkmsg'))
		assert.equal(h.events.upserts.length, 0)
		assert.ok(!h.attempts.includes(PN_SLOT), 'sessionless sender_pn slot never attempted')
		assert.deepEqual(h.pins, [])
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].diagnostics.altOutcome, `pin-gate-refused:${PN_SLOT}`)
	} finally {
		h.svc.dispose()
	}
})

test('diagnostics: sender_pn rides attrs when its slot also proves absent', async () => {
	const h = makeSvc()
	try {
		await h.inject(dmStanza('DIAG12', { sender_pn: PEER_PN, notify: 'Owner', t: '1700000000' }))
		assert.equal(h.events.decryptFailure.length, 1)
		const failure = h.events.decryptFailure[0]
		assert.equal(failure.diagnostics.attrs.sender_pn, PEER_PN)
		assert.equal(failure.diagnostics.altOutcome, `decrypt-failed:signal/no-session:${PN_SLOT}`)
		assert.ok(!('notify' in failure.diagnostics.attrs), 'notify value never rides')
	} finally {
		h.svc.dispose()
	}
})

test('claim sources: sender_lid heals the mirror PN DM', async () => {
	const h = makeSvc({ sessions: new Set([LID_SLOT]), decryptable: new Set([LID_SLOT]) })
	try {
		await h.inject({
			tag: 'message',
			attrs: { from: PEER_PN, id: 'DIAG13', type: 'text', sender_lid: PEER_LID, t: '1700000000' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
		})
		assert.equal(h.events.upserts.length, 1, 'message committed via the sender_lid slot')
		assert.equal(h.events.decryptFailure.length, 0)
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned from the successful decrypt')
	} finally {
		h.svc.dispose()
	}
})
