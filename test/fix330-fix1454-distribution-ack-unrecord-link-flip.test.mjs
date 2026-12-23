// fix1454 (HB-1043 addendum 48): a server-rejected
// distribution's un-record missed when a LID<->PN
// link flipped during the distribution send — the
// ack tracking captured the pre-flip slot, the
// delivery record wrote the post-flip slot after the
// send's await, and the error ack's delete named
// the stale slot. The member stayed recorded as
// holding a chain the server refused, and the next
// group send skipped them. The un-record now
// deletes every linked slot of the member.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PN_MEMBER = '628222@s.whatsapp.net'
const LID_MEMBER = '628222@lid'
const OTHER_MEMBER = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = (flipDuringDistribution) => {
	const bus = new TypedBus()
	const events = []
	bus.on('messages.distribution-failed', (payload) => events.push(payload))
	const sent = []
	const handlers = new Map()
	const identity = new IdentityMap()
	let flipped = false
	const signal = {
		encryptForPeer: async (peerId) => {
			// The link lands while the distribution send
			// is in flight: the tracking slot was already
			// captured, the delivery record is written
			// after this await resolves.
			if (flipDuringDistribution && !flipped && peerId.startsWith('lid-')) {
				flipped = true
				identity.link(PN_MEMBER, LID_MEMBER)
			}
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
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
		identity,
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {} })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	return { svc, sent, events, inject }
}

const ackError = (from, id) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code: '463', text: 'unreachable' } }]
})
const distFramesTo = (h, member) => h.sent.filter((node) => node.tag === 'message' && node.attrs.to === member)

test('fix1454: a link flipped during the distribution send does not strand the rejected member in the record', async () => {
	const h = makeHarness(true)
	try {
		await h.svc.send(GROUP, { text: 'satu' }, { messageId: 'F1454-G1', groupMembers: [LID_MEMBER] })
		assert.equal(distFramesTo(h, LID_MEMBER).length, 1, 'the distribution left under the LID form')
		const distId = distFramesTo(h, LID_MEMBER)[0].attrs.id

		h.inject(ackError(LID_MEMBER, distId))
		await tick()
		assert.equal(h.events.length, 1, 'the server rejection surfaces')
		assert.equal(h.events[0].code, 'messages/server-rejected')

		await h.svc.send(GROUP, { text: 'dua' }, { messageId: 'F1454-G2', groupMembers: [PN_MEMBER] })
		assert.equal(distFramesTo(h, PN_MEMBER).length, 1, 'the next group send re-distributes to the member the server refused')
	} finally {
		h.svc.dispose()
	}
})

test('fix1454 control: without a flip the un-record still re-distributes, and only to the rejected member', async () => {
	const h = makeHarness(false)
	try {
		await h.svc.send(GROUP, { text: 'satu' }, { messageId: 'F1454-C1', groupMembers: [PN_MEMBER, OTHER_MEMBER] })
		assert.equal(distFramesTo(h, PN_MEMBER).length, 1)
		assert.equal(distFramesTo(h, OTHER_MEMBER).length, 1)
		const distId = distFramesTo(h, PN_MEMBER)[0].attrs.id

		h.inject(ackError(PN_MEMBER, distId))
		await tick()
		assert.equal(h.events.length, 1)

		await h.svc.send(GROUP, { text: 'dua' }, { messageId: 'F1454-C2', groupMembers: [PN_MEMBER, OTHER_MEMBER] })
		assert.equal(distFramesTo(h, PN_MEMBER).length, 2, 'the rejected member is re-supplied')
		assert.equal(distFramesTo(h, OTHER_MEMBER).length, 1, 'the other holder is not re-supplied')
	} finally {
		h.svc.dispose()
	}
})
