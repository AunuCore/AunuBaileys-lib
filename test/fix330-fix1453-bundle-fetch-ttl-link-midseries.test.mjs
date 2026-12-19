// fix1453 (HB-1056 addendum 7): the bundle-fetch
// failure TTL split when a LID<->PN link was learned
// inside the TTL window — the failure stamped the
// pre-link session slot, the canonical slot flipped,
// and the bundle iq re-issued immediately, weakening
// the anti-hammering bound once per link event. The
// TTL now reads the youngest entry across linked
// slots, writes canonically, and a success clears
// every form.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PN_PEER = '628222@s.whatsapp.net'
const LID_PEER = '628222@lid'

const makeSvc = (signal, query, identity) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const port = {
		signal,
		identity,
		sendNode: () => {},
		query,
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	return svc
}

const noSessionSignal = () => ({
	encryptForPeer: async () => {
		throw new SignalError('no-session', 'No session record for peer')
	},
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined
})

test('fix1453: a link learned inside the TTL window does not re-issue the bundle iq', async () => {
	let queryCalls = 0
	const query = async () => {
		queryCalls += 1
		throw new TransportError('closed', 'the transport closed')
	}
	const identity = new IdentityMap()
	const svc = makeSvc(noSessionSignal(), query, identity)
	try {
		await svc.send(LID_PEER, { text: 'satu' }, { messageId: 'F1453-A', allowLidWhenPnUnknown: true }).catch((e) => e)
		assert.equal(queryCalls, 1, 'the first send ran the bundle iq')
		await svc.send(LID_PEER, { text: 'dua' }, { messageId: 'F1453-B', allowLidWhenPnUnknown: true }).catch((e) => e)
		assert.equal(queryCalls, 1, 'the TTL suppresses the iq under the same form')

		identity.link(PN_PEER, LID_PEER)
		await svc.send(PN_PEER, { text: 'tiga' }, { messageId: 'F1453-C' }).catch((e) => e)
		assert.equal(queryCalls, 1, 'the TTL still suppresses the iq under the linked form')
	} finally {
		svc.dispose()
	}
})

test('fix1453 control: a peer linked from the start keeps one TTL across forms', async () => {
	let queryCalls = 0
	const query = async () => {
		queryCalls += 1
		throw new TransportError('closed', 'the transport closed')
	}
	const identity = new IdentityMap()
	identity.link(PN_PEER, LID_PEER)
	const svc = makeSvc(noSessionSignal(), query, identity)
	try {
		await svc.send(LID_PEER, { text: 'satu' }, { messageId: 'F1453-CA' }).catch((e) => e)
		assert.equal(queryCalls, 1)
		await svc.send(PN_PEER, { text: 'dua' }, { messageId: 'F1453-CB' }).catch((e) => e)
		assert.equal(queryCalls, 1, 'the linked form reads the same TTL entry')
	} finally {
		svc.dispose()
	}
})
