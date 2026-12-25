// fix2636 (HB-1011 addendum 3): lawful peerSessionInfo inside
// a Promise carrying definitive failure fields was trusted as
// stale-session evidence, so a bundle-less retry receipt reset
// the session although the provider stated the read failed.
// The Promise is judged before adoption, so it is no evidence,
// exactly like an error-only answer. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const DEFINITIVE = [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]
const LAWFUL = [{ error: 0 }, { error: '' }, { errors: [] }, { acknowledged: true }]
const markedPromise = (value, fields) => Object.assign(Promise.resolve(value), fields)
const validInfo = () => ({ registrationId: 111, baseKey: 'base-key' })

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const makeService = (peerSessionInfo) => {
	const state = { resets: 0 }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => { state.resets += 1 },
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo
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
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	const injectRetry = async (id) => {
		const node = {
			tag: 'receipt',
			attrs: { from: PEER, id, type: 'retry' },
			content: [{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) }]
		}
		await Promise.all([...(handlers.get('receipt') ?? [])].map((handler) => handler(node)))
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
	return { service, sent, state, injectRetry }
}

const framesTo = (sent, id) => sent.filter((node) => node.tag === 'message' && node.attrs?.id === id)

const run = async (peerSessionInfo) => {
	const rig = makeService(peerSessionInfo)
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'PSI2636' })
		assert.equal(framesTo(rig.sent, 'PSI2636').length, 1)
		await rig.injectRetry('PSI2636')
		return rig
	} finally {
		rig.service.dispose()
	}
}

test('fix2636 control: lawful session info with empty refusal fields proves staleness and resets', async () => {
	for (const fields of LAWFUL) {
		const rig = await run(() => markedPromise(validInfo(), fields))
		assert.equal(rig.state.resets, 2, JSON.stringify(fields))
		assert.equal(framesTo(rig.sent, 'PSI2636').length, 2, 'the re-send frame departed')
	}
})

test('fix2636: a definitive session-info Promise is no evidence, nothing resets', async () => {
	for (const fields of DEFINITIVE) {
		const rig = await run(() => markedPromise(validInfo(), fields))
		assert.equal(rig.state.resets, 0, JSON.stringify(fields))
		assert.equal(framesTo(rig.sent, 'PSI2636').length, 2, 'the re-send still departs under the standing session')
	}
})

test('fix2636 contrast: an error-only session-info answer keeps the no-reset verdict', async () => {
	const rig = await run(async () => ({ error: 'refused' }))
	assert.equal(rig.state.resets, 0)
	assert.equal(framesTo(rig.sent, 'PSI2636').length, 2)
})
