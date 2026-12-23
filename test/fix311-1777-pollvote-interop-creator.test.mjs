// fix311-1777 — HB-914 addendum 21: the pollVote 1:1 gate
// folded interop into 'other', so a vote addressed 1:1 to an
// interop poll creator was always refused although the send
// branch encrypts per-device for interop exactly as for
// PN/LID. Group/broadcast/channel targets stay refused.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const INTEROP = '7-628222@interop'
const GROUP = '120363091111111111@g.us'

const pollVoteTo = (participant) => ({
	pollVote: {
		pollKey: { chat: GROUP, id: 'P1', participant },
		encPayload: new Uint8Array([1, 2, 3]),
		encIv: new Uint8Array(12),
		senderTimestampMs: 1700000000000
	}
})

const makeRig = () => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: buildOutgoing({ text: 'x' }).protoBytes }),
		encryptForGroup: async (_g, plaintext) => plaintext,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildOutgoing({ text: 'x' }).protoBytes,
		decryptFromGroup: async () => buildOutgoing({ text: 'x' }).protoBytes,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const sent = []
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (n) => { sent.push(n) }, // fix1983: void ack; push() number is a refused primitive ack
		onNode: () => () => {},
		creds: () => ({ me: { id: ME } }),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const svc = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: async () => {} })
	svc.start()
	return { svc, sent }
}

test('fix1777: a poll vote to an interop creator sends 1:1 encrypted', async () => {
	const rig = makeRig()
	try {
		const sent = await rig.svc.send(INTEROP, pollVoteTo(INTEROP), { messageId: 'K1777-I' })
		assert.ok(sent.id, 'the vote to the interop creator resolves')
		const frame = rig.sent.find((n) => n.tag === 'message')
		assert.equal(frame.attrs.to, INTEROP)
		const tags = (frame.content ?? []).map((c) => c.tag)
		assert.ok(tags.includes('enc'), `encrypted 1:1 frame, saw ${tags}`)
	} finally {
		rig.svc.dispose()
	}
})

test('fix1777 control: PN creator sends; group target still refused', async () => {
	const rig = makeRig()
	try {
		const sent = await rig.svc.send(PEER, pollVoteTo(PEER), { messageId: 'K1777-P' })
		assert.ok(sent.id)
		await assert.rejects(
			rig.svc.send(GROUP, pollVoteTo(PEER), { messageId: 'K1777-G', groupMembers: [PEER] }),
			(error) => error.code === 'messages/invalid-input'
		)
	} finally {
		rig.svc.dispose()
	}
})
