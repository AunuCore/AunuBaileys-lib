// fix329-fix1337 — HB-1047 addendum 7: the
// bundle-fetch failure TTL was measured on the wall
// clock — a wall correction backward suppressed the
// bundle iq far past the TTL (sends died without an
// iq after the server recovered) and one forward
// killed the TTL instantly (iq hammering). The TTL
// now measures monotonic time.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const T0 = 1700000000000

const makeSvc = (signal, query, nowFn) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query,
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: nowFn })
	svc.start()
	return svc
}

test('HB-1047 add. 7: wall jumps neither kill nor stretch the bundle-fetch TTL; monotonic expiry re-arms the iq', async () => {
	const signal = {
		encryptForPeer: async () => { throw new SignalError('no-session', 'No session record for peer') },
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
	}
	let queryCalls = 0
	const query = async () => { queryCalls += 1; throw new TransportError('closed', 'the transport closed') }
	let wall = T0
	let mono = 0
	const realPerformanceNow = performance.now
	performance.now = () => mono
	const svc = makeSvc(signal, query, () => wall)
	try {
		await svc.send(PEER, { text: 'satu' }, { messageId: 'K2A' }).catch((e) => e)
		assert.equal(queryCalls, 1, 'the first send ran the bundle iq')
		wall = T0 + 121000
		mono = 1000
		await svc.send(PEER, { text: 'dua' }, { messageId: 'K2B' }).catch((e) => e)
		assert.equal(queryCalls, 1, 'a forward wall jump does not kill the TTL early')
		wall = T0 - 90000
		mono = 31000
		await svc.send(PEER, { text: 'tiga' }, { messageId: 'K2C' }).catch((e) => e)
		assert.equal(queryCalls, 2, 'monotonic expiry past the TTL re-arms the iq despite the backward wall jump')
	} finally {
		svc.dispose()
		performance.now = realPerformanceNow
	}
})
