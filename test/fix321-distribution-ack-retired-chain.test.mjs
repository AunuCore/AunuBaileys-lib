// Fix 3.0.21 regression tests — HB-1043 addendum 3 (item 54): a
// late error ack for a retired chain's distribution un-recorded a
// member who already held the current chain. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const bus = new TypedBus()
	const events = []
	bus.on('messages.distribution-failed', (payload) => events.push(payload))
	const sent = []
	const handlers = new Map()
	const state = { keyId: 1 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: state.keyId, distributionMessage: new Uint8Array([state.keyId]) }),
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
	const svc = new MessagesService(port, bus, { sleep: async () => {} })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	return { svc, sent, events, inject, state }
}

const ackError = (from, id) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code: '463', text: 'unreachable' } }]
})
const distFrames = (h) => h.sent.filter((node) => node.tag === 'message' && node.attrs.to === MEMBER)

test('HB-1043 add. 3: a late ack for the retired chain leaves the current-chain holder recorded', async () => {
	const h = makeHarness()
	await h.svc.send(GROUP, { text: 'one' }, { messageId: 'RC1', groupMembers: [MEMBER] })
	const retiredId = distFrames(h)[0].attrs.id
	// The chain rotates: the member is re-supplied under chain 2.
	h.state.keyId = 2
	await h.svc.send(GROUP, { text: 'two' }, { messageId: 'RC2', groupMembers: [MEMBER] })
	assert.equal(distFrames(h).length, 2)
	const currentId = distFrames(h)[1].attrs.id

	// The retired chain's error ack arrives late.
	h.inject(ackError(MEMBER, retiredId))
	await tick()
	assert.equal(h.events.length, 0, 'no distribution-failed for a retired-chain ack')
	await h.svc.send(GROUP, { text: 'three' }, { messageId: 'RC3', groupMembers: [MEMBER] })
	assert.equal(distFrames(h).length, 2, 'the member still holds the current chain: no redundant re-supply')

	// Control: the current chain's own error ack still un-records.
	h.inject(ackError(MEMBER, currentId))
	await tick()
	assert.equal(h.events.length, 1, 'the current-chain ack surfaces')
	await h.svc.send(GROUP, { text: 'four' }, { messageId: 'RC4', groupMembers: [MEMBER] })
	assert.equal(distFrames(h).length, 3, 'the current-chain ack un-recorded the member')
	h.svc.dispose()
})
