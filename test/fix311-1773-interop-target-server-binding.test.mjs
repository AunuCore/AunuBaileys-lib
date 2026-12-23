// fix311-1773 — HB-746 addendum 5: the interop target binding
// checked only the integrator-user shape, never the server.
// 7-628222@newsletter passed the send gate through the interop
// arm and departed as channel plaintext (an encryption
// downgrade); 7-628222@evil.example framed to a ghost domain.
// The binding now names its servers, in the send path and in
// the send-queue / relay copies. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'
import { sendViewOnceText } from '../dist/esm/services/relay-extras.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'

const ME = '628999@s.whatsapp.net'
const INTEROP = '7-628222@interop'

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

const frames = (sent) => sent.filter((n) => n.tag === 'message')

test('fix1773: interop-shaped targets on foreign servers are refused, never plaintext', async () => {
	const rig = makeRig()
	try {
		for (const target of ['7-628222@newsletter', '7-628222@evil.example', '7-628222@g.us', '7-628222@broadcast']) {
			await assert.rejects(
				rig.svc.send(target, { text: 'secret' }, { messageId: `K1773-${target}` }),
				(error) => typeof error.code === 'string' && error.code.startsWith('messages/'),
				`${target} is refused`
			)
		}
		assert.deepEqual(frames(rig.sent), [], 'no frame (plaintext or otherwise) leaves')
	} finally {
		rig.svc.dispose()
	}
})

test('fix1773 control: a genuine interop target still sends encrypted', async () => {
	const rig = makeRig()
	try {
		const sent = await rig.svc.send(INTEROP, { text: 'halo' }, { messageId: 'K1773-OK' })
		assert.ok(sent.id)
		const frame = frames(rig.sent)[0]
		assert.equal(frame.attrs.to, INTEROP)
		const tags = (frame.content ?? []).map((c) => c.tag)
		assert.ok(tags.includes('enc') && !tags.includes('plaintext'), `encrypted frame, saw ${tags}`)
	} finally {
		rig.svc.dispose()
	}
})

test('fix1773: the send-queue and relay copies bind the server too', async () => {
	const queued = []
	const queue = createSendQueue(async (chatId) => { queued.push(chatId) })
	try {
		await assert.rejects(
			queue.send('7-628222@newsletter', { text: 'x' }),
			(error) => error.code === 'runtime/send-queue-invalid-entry'
		)
		await queue.send(INTEROP, { text: 'x' })
		assert.deepEqual(queued, [INTEROP], 'only the genuine interop target reaches the port')
	} finally {
		queue.dispose()
	}

	const relayed = []
	await assert.rejects(
		sendViewOnceText(async (jid) => { relayed.push(jid) }, '7-628222@evil.example', 'x'),
		(error) => typeof error.code === 'string'
	)
	await sendViewOnceText(async (jid) => { relayed.push(jid) }, INTEROP, 'x')
	assert.deepEqual(relayed, [INTEROP])
})
