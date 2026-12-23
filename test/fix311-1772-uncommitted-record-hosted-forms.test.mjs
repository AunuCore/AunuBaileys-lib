// fix311-1772 — HB-737 addendum 13: the never-committed record
// lookup forms omitted the hosted/plain twin. A first delivery
// from 999888@hosted.lid that decrypted but failed to parse
// recorded under the hosted pair; the plain-spelling redelivery
// never regenerated that key, so its (ratchet-consumed)
// decrypt failure struck the healthy session and three
// redeliveries escalated and reset it. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const err = (s) => new SignalError(s, s, {})

const makeSvc = () => {
	let redelivering = false
	let resets = 0
	const bus = new TypedBus()
	const escalation = []
	bus.on('messages.decrypt-failure-escalation', (p) => escalation.push(p))
	const handlers = new Map()
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			if (redelivering) throw err('decrypt-failed')
			// Decrypts, but the plaintext does not parse.
			return new Uint8Array([0x08])
		},
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => { resets += 1 },
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
			preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
		registrationId: async () => 42,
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
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60 })
	svc.start()
	const inject = async (from, id) => {
		const stanza = {
			tag: 'message',
			attrs: { from, id, type: 'text' },
			content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
		}
		for (const h of [...(handlers.get('message') ?? [])]) await h(stanza)
	}
	return {
		svc,
		escalation,
		inject,
		resets: () => resets,
		setRedelivering: () => { redelivering = true }
	}
}

for (const [first, second, label] of [
	['999888@hosted.lid', '999888@lid', 'hosted-then-plain'],
	['999888@lid', '999888@hosted.lid', 'plain-then-hosted']
]) {
	test(`fix1772: never-committed record is recognised across spellings (${label})`, async () => {
		const h = makeSvc()
		try {
			await h.inject(first, 'K1772-M')
			h.setRedelivering()
			await h.inject(second, 'K1772-M')
			await h.inject(second, 'K1772-M')
			await h.inject(second, 'K1772-M')
			assert.equal(h.escalation.length, 0, 'recognised redeliveries never escalate')
			assert.equal(h.resets(), 0, 'the healthy session is never reset')
		} finally {
			h.svc.dispose()
		}
	})
}
