// fix329-duplicate-id-envelope-guard.test.mjs —
// batch 3.0.29 item 51 (HB-737 addendum 10, fix1318): the
// duplicate-id guard compared only content — the same id
// and content with the viewOnce/ephemeral envelope
// stripped passed as a legitimate re-send, a second plain
// frame left, the committed record was overwritten, and
// the retry re-send replayed the plain envelope. The
// guard now compares the committed envelope (wrapper,
// labels, replay decisions, and a caller-supplied
// messageSecret) beside the content.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const baseSignal = () => ({
	encryptForPeer: async (_slot, bytes) => ({ kind: 'msg', body: new Uint8Array(bytes) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => new Uint8Array([1]),
	decryptFromGroup: async () => new Uint8Array([1]),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined
})

const makeSvc = () => {
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
	const port = {
		signal: baseSignal(),
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) }, // fix1983: void ack (push number is a refused primitive ack)
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	return { svc, sent }
}

const framesTo = (sent, id) => sent.filter((n) => n.tag === 'message' && n.attrs?.id === id)
const isDuplicateId = (err) => err instanceof Error && err.code === 'messages/duplicate-message-id'

test('fix1318: same id + same content with the viewOnce/ephemeral envelope stripped is refused', async () => {
	const { svc, sent } = makeSvc()
	await svc.send(PEER, { text: 'halo' }, { messageId: 'ENV1', viewOnce: 'v1', ephemeral: true })
	await assert.rejects(svc.send(PEER, { text: 'halo' }, { messageId: 'ENV1' }), isDuplicateId)
	assert.equal(framesTo(sent, 'ENV1').length, 1, 'no plain second frame leaves under the protected id')
	svc.dispose()
})

test('fix1318: same id + same content with a different caller messageSecret is refused', async () => {
	const { svc, sent } = makeSvc()
	await svc.send(PEER, { text: 'halo' }, { messageId: 'ENV2', messageSecret: new Uint8Array(32).fill(1) })
	await assert.rejects(svc.send(PEER, { text: 'halo' }, { messageId: 'ENV2', messageSecret: new Uint8Array(32).fill(2) }), isDuplicateId)
	assert.equal(framesTo(sent, 'ENV2').length, 1)
	svc.dispose()
})

test('fix1318 control: same id + same content + identical envelope stays the legitimate re-send', async () => {
	const { svc, sent } = makeSvc()
	await svc.send(PEER, { text: 'halo' }, { messageId: 'ENV3', viewOnce: 'v1', ephemeral: true })
	const resent = await svc.send(PEER, { text: 'halo' }, { messageId: 'ENV3', viewOnce: 'v1', ephemeral: true })
	assert.equal(resent.id, 'ENV3')
	assert.equal(framesTo(sent, 'ENV3').length, 2, 'the identical-envelope re-send frame leaves')
	svc.dispose()
})

test('fix1318 control: same id + same caller secret re-sends', async () => {
	const { svc, sent } = makeSvc()
	const secret = new Uint8Array(32).fill(7)
	await svc.send(PEER, { text: 'halo' }, { messageId: 'ENV4', messageSecret: secret })
	await svc.send(PEER, { text: 'halo' }, { messageId: 'ENV4', messageSecret: new Uint8Array(32).fill(7) })
	assert.equal(framesTo(sent, 'ENV4').length, 2)
	svc.dispose()
})
