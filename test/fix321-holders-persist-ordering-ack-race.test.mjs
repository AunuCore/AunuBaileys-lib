// Fix 3.0.21 regression tests — HB-1044 addendum 6 (item 71): an
// ack-rejection holder persist could land before a slower send
// persist whose older snapshot still counted the rejected member,
// resurrecting that member in the durable departure baseline.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const OTHER = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const sent = []
	const handlers = new Map()
	const durable = { snapshot: undefined }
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
		loadGroupSenderKeyHolders: async () =>
			durable.snapshot === undefined
				? undefined
				: { keyId: durable.snapshot.keyId, holders: [...durable.snapshot.holders] },
		saveGroupSenderKeyHolders: async (_groupId, snapshot) => {
			// A snapshot counting OTHER lands slowly; one without
			// it lands at once — the interleaving that used to let
			// the stale save win.
			if (snapshot.holders.some((holder) => holder.includes('628333'))) {
				await tick(90)
			}

			durable.snapshot = { keyId: snapshot.keyId, holders: [...snapshot.holders] }
		}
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
	const startService = () => {
		const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
		svc.start()
		return svc
	}

	return { sent, durable, startService, handlers }
}

const ackError = (from, id) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code: '463', text: 'unreachable' } }]
})
const distTo = (h, member) => h.sent.filter((node) => node.tag === 'message' && node.attrs.to === member)

test('HB-1044 add. 6: holder persists land in snapshot order, so an ack removal survives a slower send persist', async () => {
	const h = makeHarness()
	const svc = h.startService()
	const sending = svc.send(GROUP, { text: 'hello' }, { messageId: 'PO1', groupMembers: [MEMBER, OTHER] })
	for (let waited = 0; distTo(h, OTHER).length === 0 && waited < 60; waited += 1) {
		await tick(5)
	}

	assert.equal(distTo(h, OTHER).length, 1, 'the distribution to OTHER left while the send persist is still landing')
	const otherDistId = distTo(h, OTHER)[0].attrs.id
	for (const handler of [...(h.handlers.get('ack') ?? [])]) {
		handler(ackError(OTHER, otherDistId))
	}

	await sending
	await tick(200)
	assert.ok(durableHoldersExcludeOther(h), 'the durable baseline must not resurrect the rejected member')
	svc.dispose()

	// After a restart the rejected member is re-supplied, not
	// trusted as a holder from the stale snapshot.
	const restarted = h.startService()
	const before = distTo(h, OTHER).length
	await restarted.send(GROUP, { text: 'again' }, { messageId: 'PO2', groupMembers: [MEMBER, OTHER] })
	assert.equal(distTo(h, OTHER).length, before + 1, 'the restarted service re-supplies the rejected member')
	restarted.dispose()
})

const durableHoldersExcludeOther = (h) =>
	h.durable.snapshot !== undefined && !h.durable.snapshot.holders.some((holder) => holder.includes('628333'))
