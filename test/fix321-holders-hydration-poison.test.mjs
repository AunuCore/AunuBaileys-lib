// Fix 3.0.21 regression tests — HB-1044 addendum 2 (item 3): a
// corrupt persisted holder record poisoned the hydration memo, so
// the first send after a restart succeeded silently without the
// departure rotation and a departed member kept decrypting.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const SELF = '628111@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err && err.code === code

test('HB-1044 add. 2: provider load of a corrupt holder record never resolves undefined', async () => {
	// Batch 3.0.25 (HB-1044 add. 12) supersedes the refusal
	// this test originally pinned: a corrupt holders slot
	// wedged every group send forever, so the load now
	// heals — it rotates the own chain and answers a fresh
	// baseline. The addendum 2 point stands: the memo is
	// never poisoned into answering undefined, and the
	// second load answers the same healed baseline.
	const store = new InMemorySignalStore()
	store.loadGroupSenderKeyHolders = async () => ({ keyId: 1, holders: [42] })
	const provider = new EngineSignalProvider(store)
	const healed = await provider.loadGroupSenderKeyHolders(GROUP)
	assert.ok(healed !== undefined && Number.isInteger(healed.keyId), 'the heal answers a baseline, never undefined')
	assert.deepEqual(healed.holders, [])
	assert.deepEqual(
		await provider.loadGroupSenderKeyHolders(GROUP),
		healed,
		'the second load answers the healed baseline instead of a poisoned memo'
	)
})

test('HB-1044 add. 2 control: a valid holder record loads repeatedly', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.saveGroupSenderKeyHolders(GROUP, { keyId: 7, holders: ['628222.0'] })
	assert.deepEqual(await provider.loadGroupSenderKeyHolders(GROUP), { keyId: 7, holders: ['628222.0'] })
	assert.deepEqual(await provider.loadGroupSenderKeyHolders(GROUP), { keyId: 7, holders: ['628222.0'] })
})

const makeService = (loadHolders) => {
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
		loadGroupSenderKeyHolders: loadHolders,
		saveGroupSenderKeyHolders: async () => {}
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => sent.push(node),
		sendNodeTracked: async (node) => sent.push(node),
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
	return { svc, sent }
}

test('HB-1044 add. 2: a corrupt holder record fails the group send closed on every attempt', async () => {
	const h = makeService(async () => {
		throw new SignalError('corrupt-sender-key-state', 'stored holders are malformed')
	})
	await assert.rejects(
		h.svc.send(GROUP, { text: 'secret' }, { messageId: 'HP1', groupMembers: [MEMBER] }),
		hasCode('signal/corrupt-sender-key-state'),
		'the send must refuse instead of succeeding without a departure baseline'
	)
	assert.equal(h.sent.filter((node) => node.attrs?.to === GROUP).length, 0, 'no group ciphertext left')
	await assert.rejects(
		h.svc.send(GROUP, { text: 'secret again' }, { messageId: 'HP2', groupMembers: [MEMBER] }),
		hasCode('signal/corrupt-sender-key-state'),
		'a later send still refuses: the memo was not poisoned'
	)
	await tick()
	h.svc.dispose()
})

test('HB-1044 add. 2: a malformed holder snapshot fails closed and stays unhydrated', async () => {
	const h = makeService(async () => ({ keyId: 'not-a-number', holders: 'nope' }))
	await assert.rejects(
		h.svc.send(GROUP, { text: 'secret' }, { messageId: 'HP3', groupMembers: [MEMBER] }),
		hasCode('messages/invalid-holders-snapshot')
	)
	assert.equal(h.sent.filter((node) => node.attrs?.to === GROUP).length, 0)
	await assert.rejects(
		h.svc.send(GROUP, { text: 'secret again' }, { messageId: 'HP4', groupMembers: [MEMBER] }),
		hasCode('messages/invalid-holders-snapshot'),
		'the malformed-snapshot refusal repeats instead of degrading to no baseline'
	)
	h.svc.dispose()
})
