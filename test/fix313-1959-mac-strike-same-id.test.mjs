// fix1959 (HB-609 addendum 159): one MAC-failed message
// redelivering counted as a fresh consecutive MAC failure
// every time — three redeliveries of one id reached the
// threshold and reset a healthy session. The run no longer
// advances for the same id; the failure event and the
// below-threshold retry receipt still fire per redelivery.
// Fully offline.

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

const makeService = () => {
	let resets = 0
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
		resetPeer: async () => {
			resets += 1
		},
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
			return () => {
				handlers.get(tag).delete(handler)
			}
		},
		state: () => 'registered',
		creds: () => ({ me: { id: ME } })
	}
	const bus = new TypedBus()
	const events = { decryptFailures: [], escalation: [] }
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalation.push(e))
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
	return { service, events, inject, retryReceipts, resets: () => resets }
}

test('fix1959: three redeliveries of one MAC-failed id never escalate or reset', async () => {
	const rig = makeService()
	try {
		rig.inject('MAC-1')
		rig.inject('MAC-1')
		rig.inject('MAC-1')
		await waitFor(() => rig.events.decryptFailures.length === 3, 'three MAC failure events')
		await settle()
		assert.equal(rig.events.escalation.length, 0, 'the same id is not three consecutive failures')
		assert.equal(rig.resets(), 0, 'no session reset for one redelivered message')
		assert.equal(rig.retryReceipts().length, 3, 'the below-threshold receipt still fires per redelivery')
	} finally {
		rig.service.dispose()
	}
})

test('fix1959 control: three distinct MAC-failed ids still escalate and reset', async () => {
	const rig = makeService()
	try {
		rig.inject('MAC-1')
		rig.inject('MAC-2')
		rig.inject('MAC-3')
		await waitFor(() => rig.events.escalation.length === 1, 'the escalation')
		await waitFor(() => rig.resets() === 1, 'the session reset')
	} finally {
		rig.service.dispose()
	}
})

test('fix1959: a same-id redelivery after distinct failures does not cross the threshold', async () => {
	const rig = makeService()
	try {
		rig.inject('MAC-1')
		rig.inject('MAC-2')
		rig.inject('MAC-2')
		await waitFor(() => rig.events.decryptFailures.length === 3, 'three MAC failure events')
		await settle()
		assert.equal(rig.events.escalation.length, 0, 'the repeated id is not the third strike')
		rig.inject('MAC-3')
		await waitFor(() => rig.events.escalation.length === 1, 'a third distinct id crosses')
	} finally {
		rig.service.dispose()
	}
})
