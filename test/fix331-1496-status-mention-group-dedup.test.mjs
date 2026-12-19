// fix1496 (HB-1082 addendum 4): a status-mention group written with
// a leading zero ('0120363001-0456@g.us') and its canonical twin
// ('120363001-456@g.us') passed the send() option snapshot as two
// distinct mentions, so the group received two identical mention
// notices for one status post. Non-user snapshot entries now dedupe
// on the canonical chat id, and the notice fan-out dedupes its
// targets the same way.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP_PADDED = '0120363001-0456@g.us'
const GROUP = '120363001-456@g.us'
const pub = (fill) => {
	const o = new Uint8Array(33)
	o[0] = 5
	o.fill(fill, 1)
	return o
}
const goodBundle = () => ({ signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) }, preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }] })

const makeSvc = () => {
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([2]), keyId: 8 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => {
			sent.push(n)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, groupParticipants: async () => [PEER] })
	svc.start()
	return { svc, sent }
}
const noticeFramesToGroup = (sent) => sent.filter((n) => n.tag === 'message' && n.attrs?.to === GROUP)

test('a zero-padded group mention and its twin send one notice', async () => {
	const h = makeSvc()
	await h.svc.send('status@broadcast', { text: 'status' }, { statusAudience: [PEER], statusMentions: [GROUP_PADDED, GROUP] })
	assert.equal(noticeFramesToGroup(h.sent).length, 1)
	h.svc.dispose()
})

test('control: one plain group mention sends one notice', async () => {
	const h = makeSvc()
	await h.svc.send('status@broadcast', { text: 'status' }, { statusAudience: [PEER], statusMentions: [GROUP] })
	assert.equal(noticeFramesToGroup(h.sent).length, 1)
	h.svc.dispose()
})
