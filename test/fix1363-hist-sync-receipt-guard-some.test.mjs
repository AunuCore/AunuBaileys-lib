// fix1363-hist-sync-receipt-guard-some.test.mjs — HB-561
// addendum 5 (batch 3.0.29 item 96): sendReceipt holds
// when SOME dedup key is marked, but sendHistSyncReceipt
// held only when EVERY key was marked. A LID/PN link
// learned after the first delivery expands dedupKeys with
// an unmarked form, so a redelivery sent a duplicate
// hist_sync frame while the delivery receipt stayed held
// (afterRedelivery[delivery=1 histSync=2]). The hist_sync
// guard now mirrors the delivery guard. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_LID = '999888@lid'

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const historyProtoBytes = () => {
	const notification = new ProtoWriter().varintField(6, 3).varintField(7, 80).finish()
	const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
	return new ProtoWriter().bytesField(12, protocol).finish()
}

const makeService = () => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => historyProtoBytes(),
		decryptFromGroup: async () => historyProtoBytes(),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, service }
}

const stanza = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, t: '1700000000' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const histSyncReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'hist_sync')
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)

test('fix1363: a link learned after delivery does not re-send hist_sync on redelivery', async () => {
	const s = makeService()
	try {
		const [first] = s.port.inject(stanza('HIST-LINK-1'))
		await first
		assert.equal(deliveryReceipts(s.port).length, 1, 'the first delivery draws its delivery receipt')
		assert.equal(histSyncReceipts(s.port).length, 1, 'the first delivery draws its hist_sync receipt')

		// The LID/PN link is learned only now: the
		// redelivery's dedupKeys expand with the LID form,
		// which carries no hist_sync mark.
		assert.equal(s.port.identity.linkAltClaim(PEER, PEER_LID), true, 'the link is learned')
		const [second] = s.port.inject(stanza('HIST-LINK-1'))
		await second
		assert.equal(deliveryReceipts(s.port).length, 1, 'the delivery receipt stays held (some-marked guard)')
		assert.equal(histSyncReceipts(s.port).length, 1, 'hist_sync stays held too — no duplicate frame')
	} finally {
		s.service.dispose()
	}
})

test('fix1363: a plain redelivery without a new link still sends nothing twice', async () => {
	const s = makeService()
	try {
		const [first] = s.port.inject(stanza('HIST-PLAIN-1'))
		await first
		const [second] = s.port.inject(stanza('HIST-PLAIN-1'))
		await second
		assert.equal(deliveryReceipts(s.port).length, 1)
		assert.equal(histSyncReceipts(s.port).length, 1)
	} finally {
		s.service.dispose()
	}
})
