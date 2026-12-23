// Fix 3.0.21 regression tests — HB-1044 addendum 5 (item 57): a
// raw Error thrown by a host signal provider's holder save escaped
// send() uncoded and unretried, although the distribution had
// already succeeded and a second attempt would have delivered.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const makeHarness = (saveImpl) => {
	const sent = []
	const handlers = new Map()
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
		saveGroupSenderKeyHolders: saveImpl
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		}
	}
	const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
	svc.start()
	return { svc, sent }
}

const groupFrames = (h) => h.sent.filter((node) => node.tag === 'message' && node.attrs.to === GROUP)

test('HB-1044 add. 5: a one-shot raw holder-save throw is wrapped transient and the send retries to success', async () => {
	let failuresLeft = 1
	const h = makeHarness(async () => {
		if (failuresLeft > 0) {
			failuresLeft -= 1
			throw new Error('disk hiccup')
		}
	})
	const stored = await h.svc.send(GROUP, { text: 'hello' }, { messageId: 'RT1', groupMembers: [MEMBER] })
	assert.equal(stored.id, 'RT1')
	assert.equal(groupFrames(h).length, 1, 'the group ciphertext left on the retry')
	assert.equal(h.svc.deadLetters().length, 0)
	h.svc.dispose()
})

test('HB-1044 add. 5: a persistent raw holder-save throw exhausts the budget with a structured code', async () => {
	const h = makeHarness(async () => {
		throw new Error('disk is gone')
	})
	await assert.rejects(
		h.svc.send(GROUP, { text: 'hello' }, { messageId: 'RT2', groupMembers: [MEMBER] }),
		(err) => err && err.code === 'signal/store-failed',
		'the caller receives a coded structured error, never the raw throw'
	)
	assert.equal(groupFrames(h).length, 0, 'the send still fails closed: no ciphertext without a durable baseline')
	const dead = h.svc.deadLetters()
	assert.equal(dead.length, 1)
	assert.equal(dead[0].errorCode, 'signal/store-failed')
	assert.equal(dead[0].attempts, 5, 'the full retry budget ran')
	h.svc.dispose()
})
