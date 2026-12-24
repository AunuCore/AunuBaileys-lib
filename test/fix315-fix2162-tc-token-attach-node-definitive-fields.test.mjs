// fix2162 (HB-1069 addendum 26): a tc-token node carrying
// the definitive failure fields beside a lawful tag,
// timestamp and token bytes still attached to the 1:1
// stanza although the port stated the token read failed.
// It now answers no attach, like the error-only node.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const tokenNode = (fields = {}) => ({
	tag: 'tctoken',
	attrs: { t: String(Math.floor(Date.now() / 1000)) },
	content: new Uint8Array([1, 2, 3, 4]),
	...fields
})

const makeService = (buildTcTokenNode) => {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const sent = []
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) },
		sendNodeTracked: async (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		buildTcTokenNode
	}
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { service, sent }
}

const attachedTokens = (sent) =>
	sent
		.filter((node) => node.tag === 'message')
		.flatMap((node) => (Array.isArray(node.content) ? node.content : []))
		.filter((child) => child.tag === 'tctoken')

test('fix2162 control: a lawful token node attaches to the stanza', async () => {
	const rig = makeService(async () => tokenNode())
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'TCT2162-C' })
		assert.equal(attachedTokens(rig.sent).length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, answer] of [
	['a token node with an error field', () => tokenNode({ error: 'token read failed' })],
	['a token node with acknowledged false', () => tokenNode({ acknowledged: false })],
	['an error-only node (contrast)', () => ({ error: 'token read failed' })],
	['an undefined node (contrast)', () => undefined]
]) {
	test(`fix2162: ${label} departs tokenless`, async () => {
		const rig = makeService(async () => answer())
		try {
			await rig.service.send(PEER, { text: 'halo' }, { messageId: 'TCT2162-T' })
			assert.equal(rig.sent.filter((node) => node.tag === 'message').length, 1, 'the stanza still departs')
			assert.equal(attachedTokens(rig.sent).length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
