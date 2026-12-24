// fix2166 (HB-790 addendum 7): credentials carrying the
// definitive failure fields beside a lawful me.id were
// trusted as our identity on the send path although the
// port stated the creds read failed. They now answer the
// no-credentials result at the portCreds funnel, like the
// error-only answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const makeService = (creds) => {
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
		creds: () => creds,
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { service, sent }
}

test('fix2166 control: lawful credentials stamp our identity on the record', async () => {
	const rig = makeService({ me: { id: SELF } })
	try {
		const record = await rig.service.send(PEER, { text: 'halo' }, { messageId: 'CRD2166-C' })
		assert.equal(record.from, SELF)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, creds] of [
	['credentials with an error field', { me: { id: SELF }, error: 'creds read failed' }],
	['credentials with acknowledged false', { me: { id: SELF }, acknowledged: false }],
	['an error-only answer (contrast)', { error: 'creds read failed' }],
	['an answer with no me (contrast)', {}]
]) {
	test(`fix2166: ${label} stamp no identity`, async () => {
		const rig = makeService(creds)
		try {
			const record = await rig.service.send(PEER, { text: 'halo' }, { messageId: 'CRD2166-T' })
			assert.equal(record.from, '')
		} finally {
			rig.service.dispose()
		}
	})
}
