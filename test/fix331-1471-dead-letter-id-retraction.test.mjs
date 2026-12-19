// fix1471 (HB-609 addendum 142): inbound dead-letter entries carried
// no message id and no participant, so nothing could ever retract
// one — a message whose decrypt failures exhausted its budget left
// a loss record standing beside the very message that later healed
// and committed. Entries now carry the id and participant of the
// message they mourn, and a commit retracts the entries it heals
// (emitting messages.dead-letter-retracted), while entries for a
// different sender under the same id stay standing.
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
const pub = (fill) => {
	const o = new Uint8Array(33)
	o[0] = 5
	o.fill(fill, 1)
	return o
}
const goodBundle = () => ({ signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) }, preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }] })

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], deadLetter: [], retracted: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p.message))
	bus.on('messages.dead-letter', (p) => events.deadLetter.push(p))
	bus.on('messages.dead-letter-retracted', (p) => events.retracted.push(p))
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
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let r
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) {
			r = await h(stanza)
		}

		return r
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
	ownPreKeyBundle: async () => goodBundle(),
	identityKeyPair: async () => ({ publicKey: pub(12) }),
	registrationId: async () => 4242,
	peerSessionInfo: async () => undefined,
	...over
})
const groupStanza = (id, participant = PEER) => ({ tag: 'message', attrs: { from: GROUP, participant, id, type: 'text' }, content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: new Uint8Array([9]) }] })
const peerStanza = (id, from = PEER) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([9]) }]
})

test('group decline-budget exhaustion records id+participant, heal retracts it', async () => {
	const state = { healed: false }
	const h = makeSvc(baseSignal({
		decryptFromGroup: async () => {
			if (!state.healed) {
				throw err('no-sender-key')
			}

			return buildMessageProto({ text: 'halo' })
		}
	}))
	for (let i = 1; i <= 3; i++) {
		await h.inject(groupStanza('K1-MSG'))
	}

	const dead = h.svc.deadLetters()
	assert.equal(dead.length, 1)
	assert.equal(dead[0].id, 'K1-MSG')
	assert.equal(dead[0].participant, PEER)
	state.healed = true
	await h.inject(groupStanza('K1-MSG'))
	assert.equal(h.events.upserts.filter((m) => m.id === 'K1-MSG').length, 1)
	assert.equal(h.svc.deadLetters().length, 0, 'the healed message leaves no loss record behind')
	assert.equal(h.events.retracted.length, 1)
	assert.equal(h.events.retracted[0].entry.id, 'K1-MSG')
	h.svc.dispose()
})

test('1:1 recovery-series exhaustion records the id, heal retracts it', async () => {
	const state = { healed: false }
	const h = makeSvc(baseSignal({
		decryptFromPeer: async () => {
			if (!state.healed) {
				throw err('no-session')
			}

			return buildMessageProto({ text: 'halo' })
		}
	}))
	for (let i = 1; i <= 8; i++) {
		await h.inject(peerStanza('K1B-MSG'))
	}

	const dead = h.svc.deadLetters().filter((e) => e.errorCode === 'messages/recovery-receipt-limit')
	assert.equal(dead.length, 1)
	assert.equal(dead[0].id, 'K1B-MSG')
	state.healed = true
	await h.inject(peerStanza('K1B-MSG'))
	assert.equal(h.events.upserts.filter((m) => m.id === 'K1B-MSG').length, 1)
	assert.equal(h.svc.deadLetters().filter((e) => e.errorCode === 'messages/recovery-receipt-limit').length, 0)
	assert.equal(h.events.retracted.length, 1)
	h.svc.dispose()
})

test('control: a message that commits first try records and retracts nothing', async () => {
	const h = makeSvc(baseSignal({}))
	await h.inject(groupStanza('K1-MSG'))
	assert.equal(h.events.upserts.length, 1)
	assert.equal(h.svc.deadLetters().length, 0)
	assert.equal(h.events.retracted.length, 0)
	h.svc.dispose()
})
