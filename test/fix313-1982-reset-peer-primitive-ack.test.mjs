// fix1982 (HB-609 addendum 162): resetPeerTracked refused
// only a false/null ack, so a primitive, array, or object
// ack read as a landed reset and the escalation receipt
// issued over a session that still stood. Only a void ack
// is lawful now (Promise<void> contract). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

const makeService = (resetPeer) => {
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: protoBytes }),
		encryptForGroup: async (_groupId, plaintext) => plaintext,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }),
		processPeerBundle: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => {
			const pub = (fill) => {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(fill, 1)
				return out
			}
			return {
				signedPreKey: {
					keyId: 1,
					keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) },
					signature: new Uint8Array(64).fill(9)
				},
				preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
			}
		},
		identityKeyPair: async () => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		registrationId: async () => 4242,
		resetPeer,
		decryptFromPeer: async () => {
			throw new SignalError(
				'invalid-ciphertext',
				'decryptFromPeer: ratchet message fails its MAC on a known receiving chain'
			)
		},
		decryptFromGroup: async () => buildOutgoing({ text: 'grup' }).protoBytes
	}
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => {
			sent.push(node)
		},
		query: async () => {
			throw new Error('query is not used by these tests')
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) }
		},
		state: () => 'registered',
		creds: () => ({ me: { id: ME } })
	}
	const bus = new TypedBus()
	const events = { decryptFailures: [], resetFailed: [] }
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.session-reset-failed', (e) => events.resetFailed.push(e))
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	const inject = (id) => {
		const node = {
			tag: 'message',
			attrs: { from: PEER, id, type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
		}
		for (const handler of [...(handlers.get('message') ?? [])]) handler(node)
	}
	const retryReceipts = () => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')
	return { service, events, inject, retryReceipts }
}

for (const [label, ack] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', Number.NaN], ['array', []], ['object', {}]]) {
	test(`fix1982: a reset ack of ${label} surfaces session-reset-failed, receipt withheld`, async () => {
		const rig = makeService(async () => ack)
		try {
			rig.inject('MAC-1')
			rig.inject('MAC-2')
			await waitFor(() => rig.events.decryptFailures.length === 2, 'two MAC failures')
			await settle()
			assert.equal(rig.retryReceipts().length, 2, 'below-threshold receipts only')
			rig.inject('MAC-3')
			await waitFor(() => rig.events.resetFailed.length === 1, 'the reset-failed verdict')
			await settle()
			assert.equal(rig.events.resetFailed[0].code, 'signal/reset-peer-failed')
			assert.equal(rig.retryReceipts().length, 2, 'the escalation receipt is withheld')
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix1982 control: a void reset ack issues the escalation receipt', async () => {
	const rig = makeService(async () => {})
	try {
		rig.inject('MAC-1')
		rig.inject('MAC-2')
		await waitFor(() => rig.events.decryptFailures.length === 2, 'two MAC failures')
		rig.inject('MAC-3')
		await waitFor(() => rig.retryReceipts().length === 3, 'the escalation receipt')
		assert.equal(rig.events.resetFailed.length, 0)
	} finally {
		rig.service.dispose()
	}
})
