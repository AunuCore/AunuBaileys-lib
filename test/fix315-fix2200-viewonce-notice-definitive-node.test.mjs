// fix2200 (HB-723 addendum 16): a view-once-unavailable
// notice node carrying the definitive failure fields still
// emitted its event and drew a retry receipt although the
// stanza was stated failed. It now earns neither, exactly
// like a notice naming a ghost chat. Fully offline.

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

const noticeNode = (fields = {}, from = PEER) => ({
	tag: 'notification',
	attrs: { from, id: 'VO2200', type: 'view_once_unavailable_fanout', t: '1700000000' },
	content: [],
	...fields
})
const retryReceipts = (rig) => rig.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')

test('fix2200 control: a lawful notice emits and draws a retry receipt', async () => {
	const rig = makeRig({ options: { viewOnceResend: true } })
	try {
		rig.inject(noticeNode())
		await settle()
		assert.equal(rig.named('messages.view-once-unavailable').length, 1)
		assert.equal(retryReceipts(rig).length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, node] of [
	['a notice with an error field', noticeNode({ error: 'notice read failed' })],
	['a notice with acknowledged false', noticeNode({ acknowledged: false })],
	['a ghost chat (contrast)', noticeNode({}, '628999@foreign.example')]
]) {
	test(`fix2200: ${label} emits nothing and receipts nothing`, async () => {
		const rig = makeRig({ options: { viewOnceResend: true } })
		try {
			rig.inject(node)
			await settle()
			assert.equal(rig.named('messages.view-once-unavailable').length, 0)
			assert.equal(retryReceipts(rig).length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
