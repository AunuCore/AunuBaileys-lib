// fix332-fix1654 — batch 3.0.32 item 86 (HB-614 addendum 24,
// run-3080): sessionCandidatesFor took `participant` as the
// retry requester on every receipt, so a 1:1 retry receipt
// naming a third party in `participant` reset the VICTIM's
// session slots on the sender's stale-registration evidence.
// The participant now names the requester only where `from`
// is a group/broadcast chat; on a 1:1 receipt the requester
// is `from`, and a participant naming the same account may
// still supply its device form. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const A = '628111000001@s.whatsapp.net'
const V = '628999000002@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeSvc = (over = {}) => {
	const bus = new TypedBus()
	const events = { retryNotFound: [], receiptFailed: [] }
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	bus.on('messages.receipt-failed', (p) => events.receiptFailed.push(p))
	const resets = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async (peer) => { resets.push(peer) },
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
			preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
		registrationId: async () => 42,
		peerSessionInfo: async () => ({ registrationId: 111, baseKey: 'BK7=' }),
		...over
	}
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) },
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
	return { svc, events, sent, inject, resets }
}

const regBytes = (n) => new Uint8Array([(n >> 8) & 0xff, n & 0xff])

const runCase = async (extraAttrs, reg) => {
	const h = makeSvc()
	try {
		await h.svc.send(A, { text: 'halo' }, { messageId: 'PR1' })
		const receipt = {
			tag: 'receipt',
			attrs: { from: A, id: 'PR1', type: 'retry', ...extraAttrs },
			content: [{ tag: 'registration', attrs: {}, content: regBytes(reg) }]
		}
		await h.inject(receipt)
		return {
			victim: h.resets.filter((p) => p.includes('628999000002')).length,
			attacker: h.resets.filter((p) => p.includes('628111000001')).length,
			resets: h.resets
		}
	} finally {
		h.svc.dispose()
	}
}

test('fix1654: a 1:1 retry receipt naming a victim in participant does not reset the victim', async () => {
	const { victim, attacker } = await runCase({ participant: V }, 999)
	assert.equal(victim, 0, 'the third party named in participant must keep its session')
	assert.ok(attacker > 0, 'the actual requester stale-registration reset still runs')
})

test('fix1654 control: without participant only the sender slots reset', async () => {
	const { victim, attacker } = await runCase({}, 999)
	assert.equal(victim, 0)
	assert.ok(attacker > 0)
})

test('fix1654 control: a matching registration resets nobody', async () => {
	const { victim, attacker } = await runCase({ participant: V }, 111)
	assert.equal(victim, 0)
	assert.equal(attacker, 0)
})

test('fix1654: a same-account device participant still targets the requester slots', async () => {
	const { victim, attacker, resets } = await runCase({ participant: '628111000001:5@s.whatsapp.net' }, 999)
	assert.equal(victim, 0)
	assert.ok(attacker > 0)
	assert.ok(resets.some((p) => p.includes('628111000001')), 'the device form of the requester stays a reset candidate')
})
