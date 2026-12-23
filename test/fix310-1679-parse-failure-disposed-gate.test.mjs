// fix310-1679-parse-failure-disposed-gate.test.mjs
// HB-698 addendum 56 (fix1679, batch 3.1.0 item 11):
// noteParseFailure emitted 'messages.decrypt-failure' with no
// disposed gate, unlike noteDecryptFailure /
// noteValidationFailure / noteMacValidationFailure. When
// disposal lands during the post-decrypt success accounting
// (a reentrant host identity callback), the parse verdict was
// announced from the dead service. The emit is now gated on
// the live service; the never-committed record is still
// written (the HB-698 addendum 14 discard discipline writes
// its record while disposed too), because disposal during
// accounting slips past the addendum-14 discard check and the
// redelivery must stay recognised instead of striking the
// healthy session.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const err = (s) => new SignalError(s, s, {})

const makeSvc = () => {
	let svcRef
	let armed = false
	let disposedMidFlight = false
	let redelivering = false
	let resetCalls = 0
	const identity = {
		pnFor: () => {
			if (armed && !disposedMidFlight) {
				disposedMidFlight = true
				svcRef.dispose()
			}
			return undefined
		},
		lidFor: () => {
			if (armed && !disposedMidFlight) {
				disposedMidFlight = true
				svcRef.dispose()
			}
			return undefined
		},
		linkAltClaim: () => false
	}
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			if (redelivering) throw err('decrypt-failed')
			armed = true
			return new Uint8Array([0x08])
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {
			resetCalls += 1
		},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const bus = new TypedBus()
	const decryptFailure = []
	const escalation = []
	bus.on('messages.decrypt-failure', (p) => decryptFailure.push(p))
	bus.on('messages.decrypt-failure-escalation', (p) => escalation.push(p))
	const handlers = new Map()
	const port = {
		signal,
		identity,
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svcRef = svc
	svc.start()
	const stanza = {
		tag: 'message',
		attrs: { from: PEER, id: 'KB-parse', type: 'text' },
		content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
	}
	const inject = async () => {
		for (const h of [...(handlers.get('message') ?? [])]) await h(stanza)
	}
	return {
		svc,
		inject,
		decryptFailure,
		escalation,
		disposedMidFlight: () => disposedMidFlight,
		resetCalls: () => resetCalls,
		setRedelivering: () => {
			redelivering = true
			armed = false
		}
	}
}

test('HB-698 addendum 56: a parse failure settling after disposal announces nothing, and its redelivery stays recognised', async () => {
	const h = makeSvc()
	try {
		await h.inject()
		assert.equal(h.disposedMidFlight(), true, 'staging: disposal landed during the success accounting')
		assert.equal(h.decryptFailure.length, 0, 'treatment: no decrypt-failure emit from the dead service')

		// The server redelivers the never-committed stanza; its
		// ratchet key is consumed, so decryption now fails. The
		// record written for the parse failure must recognise
		// the redelivery — three of them must not escalate or
		// reset the healthy session.
		h.svc.start()
		h.setRedelivering()
		await h.inject()
		await h.inject()
		await h.inject()
		assert.equal(h.escalation.length, 0, 'redelivery: recognised, never escalated')
		assert.equal(h.resetCalls(), 0, 'redelivery: the healthy session is never reset')
	} finally {
		h.svc.dispose()
	}
})
