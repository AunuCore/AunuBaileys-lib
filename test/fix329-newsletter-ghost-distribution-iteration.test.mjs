// fix329-newsletter-ghost-distribution-iteration.test.mjs —
// batch 3.0.29 item 49 (HB-609 addendum 136, fix1316): the
// channel plaintext iteration stopped at the first candidate
// that parsed — a ghost sender-key distribution (empty
// groupId/bytes, a shape the encoder refuses) committed as
// the channel post and shadowed the valid post behind it.
// The parse now refuses the ghost shape, and the channel
// iteration skips distribution shapes (protocol, never a
// post) like parse failures; a lone distribution candidate
// keeps the structural decrypt-failure verdict.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const CHANNEL = '120363000000000001@newsletter'

const baseSignal = () => ({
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
})

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const port = {
		signal: baseSignal(),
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
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, inject }
}

const plain = (body) => ({ tag: 'plaintext', attrs: {}, content: body })
// field 2 (senderKeyDistributionMessage): inner field 1 groupId '' + field 2 distribution ''
const ghostDistribution = new Uint8Array([0x12, 0x04, 0x0a, 0x00, 0x12, 0x00])
const validDistribution = buildMessageProto({ senderKeyDistribution: { groupId: '120363001@g.us', distribution: new Uint8Array([9, 9, 9]) } })
const validText = buildMessageProto({ text: 'halo kanal' })
const channelStanza = (id, content) => ({ tag: 'message', attrs: { from: CHANNEL, id, type: 'text' }, content })

test('fix1316: a ghost distribution first does not shadow the valid post behind it', async () => {
	const h = makeSvc()
	await h.inject(channelStanza('GHOST1', [plain(ghostDistribution), plain(validText)]))
	assert.equal(h.events.upserts.length, 1)
	assert.equal(h.events.upserts[0].message.content.text, 'halo kanal', 'the valid post commits, not the ghost distribution')
	h.svc.dispose()
})

test('fix1316: a well-formed distribution first is skipped as a non-post shape', async () => {
	const h = makeSvc()
	await h.inject(channelStanza('GHOST2', [plain(validDistribution), plain(validText)]))
	assert.equal(h.events.upserts.length, 1)
	assert.equal(h.events.upserts[0].message.content.text, 'halo kanal')
	h.svc.dispose()
})

test('fix1316: a lone ghost distribution takes the decrypt-failure verdict, never a post commit', async () => {
	const h = makeSvc()
	await h.inject(channelStanza('GHOST3', [plain(ghostDistribution)]))
	assert.equal(h.events.upserts.length, 0, 'no ghost post is committed')
	assert.equal(h.events.decryptFailure.length, 1, 'the structural decrypt-failure verdict stands')
	h.svc.dispose()
})

test('fix1316 control: a lone valid post still commits', async () => {
	const h = makeSvc()
	await h.inject(channelStanza('GHOST4', [plain(validText)]))
	assert.equal(h.events.upserts.length, 1)
	assert.equal(h.events.upserts[0].message.content.text, 'halo kanal')
	h.svc.dispose()
})
