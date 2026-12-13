// Fix 3.0.21 regression tests — HB-1044 addendum 7 (item 99): a
// non-structured rejection from the host send port (a plain Error)
// escaped send() uncoded, skipped the retry budget, and
// dead-lettered on the first attempt. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { TransportError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const MEMBER = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'

const makeHarness = (trackedImpl) => {
	const sent = []
	const handlers = new Map()
	const state = { trackedCalls: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {}
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => sent.push(node),
		sendNodeTracked: async (node) => {
			state.trackedCalls += 1
			await trackedImpl(state.trackedCalls, node)
			sent.push(node)
		},
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		}
	}
	const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
	svc.start()
	return { svc, sent, state }
}

test('HB-1044 add. 7: a plain-Error port rejection is transient and the send retries to success', async () => {
	const h = makeHarness(async (call) => {
		if (call <= 2) {
			throw new Error('socket reset')
		}
	})
	const stored = await h.svc.send(PEER, { text: 'hello' }, { messageId: 'FP1' })
	assert.equal(stored.id, 'FP1')
	assert.equal(h.state.trackedCalls, 3)
	assert.equal(h.svc.deadLetters().length, 0)
	h.svc.dispose()
})

test('HB-1044 add. 7: a persistent plain-Error port rejection exhausts the budget coded', async () => {
	const h = makeHarness(async () => {
		throw new Error('socket reset')
	})
	await assert.rejects(
		h.svc.send(PEER, { text: 'hello' }, { messageId: 'FP2' }),
		(err) => err && err.code === 'transport/send-failed',
		'the caller receives the structured transport code, never the raw Error'
	)
	assert.equal(h.state.trackedCalls, 5, 'the full Bagian 7 budget ran')
	const dead = h.svc.deadLetters()
	assert.equal(dead.length, 1)
	assert.equal(dead[0].errorCode, 'transport/send-failed')
	assert.equal(dead[0].attempts, 5)
	h.svc.dispose()
})

test('HB-1044 add. 7: a structured port rejection keeps its own code through the budget', async () => {
	const h = makeHarness(async () => {
		throw new TransportError('closed', 'the socket is closed')
	})
	await assert.rejects(h.svc.send(PEER, { text: 'hello' }, { messageId: 'FP3' }), (err) => err && err.code === 'transport/closed')
	assert.equal(h.state.trackedCalls, 5)
	assert.equal(h.svc.deadLetters()[0].errorCode, 'transport/closed')
	h.svc.dispose()
})

test('HB-1044 add. 7: group distribution draws its own budget under a plain-Error port', async () => {
	const h = makeHarness(async () => {
		throw new Error('socket reset')
	})
	await assert.rejects(
		h.svc.send(GROUP, { text: 'hello' }, { messageId: 'FP4', groupMembers: [MEMBER] }),
		(err) => err && err.code === 'transport/send-failed'
	)
	// 3 distribution attempts inside each of 5 send attempts.
	assert.equal(h.state.trackedCalls, 15)
	h.svc.dispose()
})
