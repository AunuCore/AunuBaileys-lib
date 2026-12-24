// fix2203 (HB-502 addendum 1): message-secret bytes carrying
// the definitive failure fields were still stamped into the
// sent record although the secret read was stated failed.
// They now refuse invalid-message-secret before any stamp,
// on both the send path and the shared builder. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const withFields = (value, fields) => Object.assign(value, fields)

const makeRig = ({ signal: signalPatch = {}, port: portPatch = {}, options = {}, creds = { me: { id: SELF } }, holdersAnswer } = {}) => {
	const state = { injections: 0, bundleProcessed: false, failEncrypt: false }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {
			state.injections += 1
			state.bundleProcessed = true
		},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => holdersAnswer,
		saveGroupSenderKeyHolders: async () => {},
		...signalPatch
	}
	const sent = []
	const handlers = new Map()
	const bus = new TypedBus()
	const events = []
	for (const name of ['message-receipt.update', 'messages.media-update', 'messages.view-once-unavailable', 'messages.meta-ai', 'messages.decrypt-failure', 'messages.retry-unresolvable', 'messages.receipt-failed']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}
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
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		...portPatch
	}
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		groupParticipants: async () => [PEER],
		...options
	})
	service.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	const frames = () => sent.filter((node) => node.tag === 'message')
	const named = (name) => events.filter((event) => event.name === name)
	return { service, sent, state, events, inject, frames, named }
}

const secretOf = (fields) => withFields(new Uint8Array(32).fill(5), fields)

test('fix2203 control: a lawful secret is stamped on the record', async () => {
	const rig = makeRig()
	try {
		const record = await rig.service.send(PEER, { text: 'halo' }, { messageId: 'SEC2203-C', messageSecret: new Uint8Array(32).fill(5) })
		assert.equal(record.messageSecret?.length, 32)
		assert.equal(rig.frames().length, 1)
		assert.equal(buildOutgoing({ text: 'halo' }, { messageSecret: new Uint8Array(32).fill(5) }).messageSecret?.length, 32)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, messageSecret] of [
	['secret bytes with an error field', secretOf({ error: 'secret read failed' })],
	['secret bytes with acknowledged false', secretOf({ acknowledged: false })],
	['an error-only record (contrast)', { error: 'secret read failed' }]
]) {
	test(`fix2203: ${label} refuses invalid-message-secret`, async () => {
		const rig = makeRig()
		try {
			await assert.rejects(
				rig.service.send(PEER, { text: 'halo' }, { messageId: 'SEC2203-T', messageSecret }),
				(err) => err.code === 'content/invalid-message-secret'
			)
			assert.equal(rig.frames().length, 0)
			assert.throws(
				() => buildOutgoing({ text: 'halo' }, { messageSecret }),
				(err) => err.code === 'content/invalid-message-secret'
			)
		} finally {
			rig.service.dispose()
		}
	})
}
