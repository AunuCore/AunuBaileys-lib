// fix1839 (HB-609 addendum 155): the enc candidate walk
// counted identical copies (same type + bytes) against the
// 16-attempt decrypt cap — 16 copies of one mac-failing
// ciphertext exhausted the cap and the genuine 17th
// candidate was never tried, although re-attempting the
// identical ciphertext cannot change the verdict. Identical
// candidates now dedupe before the cap; the examined budget
// still bounds the walk and distinct failures still cap.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeSvc = (decryptFromPeer) => {
	const bus = new TypedBus()
	const events = { upserts: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	const handlers = new Map()
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer,
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
	}
	return { svc, events, inject }
}

const enc = (type, byte) => ({ tag: 'enc', attrs: { type }, content: new Uint8Array([byte]) })
const stanza = (id, content) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content })

test('fix1839: 16 identical failing copies do not shadow the genuine 17th candidate', async () => {
	const bodies = []
	const h = makeSvc(async (_peer, _kind, body) => {
		bodies.push(body[0])
		if (body[0] === 7) return buildMessageProto({ text: 'halo' })
		throw new SignalError('mac-failed', 'mac-failed')
	})
	const copies = Array.from({ length: 16 }, () => enc('msg', 9))
	await h.inject(stanza('D1', [...copies, enc('msg', 7)]))
	assert.equal(h.events.upserts.length, 1, 'the genuine candidate decrypted')
	assert.deepEqual(bodies, [9, 7], 'the identical ciphertext was attempted once')
	h.svc.dispose()
})

test('fix1839: same bytes under a different type are a distinct candidate', async () => {
	const kinds = []
	const h = makeSvc(async (_peer, kind, body) => {
		kinds.push(kind)
		if (kind === 'pkmsg') return buildMessageProto({ text: 'halo' })
		throw new SignalError('mac-failed', 'mac-failed')
	})
	await h.inject(stanza('D2', [enc('msg', 9), enc('pkmsg', 9)]))
	assert.equal(h.events.upserts.length, 1)
	assert.deepEqual(kinds, ['msg', 'pkmsg'])
	h.svc.dispose()
})

test('fix1839 control: 16 distinct failing candidates still exhaust the attempt cap', async () => {
	const bodies = []
	const h = makeSvc(async (_peer, _kind, body) => {
		bodies.push(body[0])
		if (body[0] === 7) return buildMessageProto({ text: 'halo' })
		throw new SignalError('mac-failed', 'mac-failed')
	})
	const distinct = Array.from({ length: 16 }, (_v, i) => enc('msg', 10 + i))
	await h.inject(stanza('C1', [...distinct, enc('msg', 7)]))
	assert.equal(h.events.upserts.length, 0)
	assert.equal(bodies.length, 16)
	assert.ok(!bodies.includes(7))
	h.svc.dispose()
})
