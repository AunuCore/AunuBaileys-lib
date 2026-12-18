// fix329-fix1339 — HB-1047 addendum 9: the status
// audience-resolution phase ran outside the lock-work
// accounting — a slow roster resolution crossed the
// abandon horizon, the lock was released
// mid-resolution, and the next status send framed
// first (reorder plus a duplicate-id guard window).
// Resolution of a multi-device audience now counts
// as lock work from its first await.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ME = '628111@s.whatsapp.net'
const T0 = 1700000000000

const baseSignal = {
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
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

const makeSvc = (serviceOpts) => {
	const bus = new TypedBus()
	const events = { lockAbandoned: [] }
	bus.on('messages.lock-abandoned', (p) => events.lockAbandoned.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal: baseSignal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) },
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => T0, ...serviceOpts })
	svc.start()
	return { svc, events, sent }
}

test('HB-1047 add. 9: a slow status resolution holds the lock; the next status frames after it', async () => {
	const slowMembers = new Set(Array.from({ length: 20 }, (_, i) => `6283${String(100 + i)}@s.whatsapp.net`))
	const deviceRoster = async (jid) => {
		if (slowMembers.has(jid)) await sleep(55)
		return [jid]
	}
	const h = makeSvc({ lockTimeoutMs: 60, deviceRoster })
	try {
		const s1 = h.svc.send('status@broadcast', { text: 'status satu' }, { messageId: 'K4S1', statusAudience: [...slowMembers] }).catch((e) => e)
		await sleep(700)
		const s2first = await h.svc.send('status@broadcast', { text: 'status dua' }, { messageId: 'K4S2', statusAudience: ['628399@s.whatsapp.net'] }).catch((e) => e)
		assert.equal(s2first && s2first.code, 'messages/lock-timeout', 'the second send waits behind the resolving first send instead of jumping it')
		await s1
		// The first caller settles at the hold bound while
		// its send continues under the lock; wait for its
		// frame, then retry the second send the way a host
		// retries a lock-timeout.
		let frames = []
		for (let waited = 0; waited < 6000; waited += 100) {
			frames = h.sent.filter((n) => n.tag === 'message').map((n) => n.attrs.id)
			if (frames.length >= 1) break
			await sleep(100)
		}
		assert.deepEqual(frames, ['K4S1'], 'the first status frames first despite its slow resolution')
		assert.equal(h.events.lockAbandoned.length, 0, 'the lock was never abandoned mid-resolution')
		await h.svc.send('status@broadcast', { text: 'status dua' }, { messageId: 'K4S2', statusAudience: ['628399@s.whatsapp.net'] }).catch((e) => e)
		for (let waited = 0; waited < 6000; waited += 100) {
			frames = h.sent.filter((n) => n.tag === 'message').map((n) => n.attrs.id)
			if (frames.length >= 2) break
			await sleep(100)
		}
		assert.deepEqual(frames, ['K4S1', 'K4S2'], 'the retried second status frames after the first')
	} finally {
		h.svc.dispose()
	}
})
