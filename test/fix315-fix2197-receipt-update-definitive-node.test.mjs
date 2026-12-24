// fix2197 (HB-723 addendum 14): a receipt update whose node,
// participants container, or participant entry carried the
// definitive failure fields was still announced although the
// stanza was stated failed. Definitive parts contribute no
// receipt and no fallback resurrects the update. Offline.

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

const receiptNode = (mutate) => {
	const node = {
		tag: 'receipt',
		attrs: { from: GROUP, id: 'RCPT2197', type: 'read' },
		content: [{
			tag: 'participants',
			attrs: {},
			content: [{ tag: 'participant', attrs: { key: PEER, message_id: 'RCPT2197' }, content: [] }]
		}]
	}
	mutate?.(node)
	return node
}

test('fix2197 control: a lawful participants receipt is announced', async () => {
	const rig = makeRig()
	try {
		rig.inject(receiptNode())
		await settle()
		assert.equal(rig.named('message-receipt.update').length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, node] of [
	['a node with an error field', receiptNode((n) => { n.error = 'receipt read failed' })],
	['a node with acknowledged false', receiptNode((n) => { n.acknowledged = false })],
	['a participants container with acknowledged false', receiptNode((n) => { n.content[0].acknowledged = false })],
	['a participant entry with an error field', receiptNode((n) => { n.content[0].content[0].error = 'receipt read failed' })],
	['a ghost chat (contrast)', { tag: 'receipt', attrs: { from: '628999@foreign.example', id: 'RCPT2197', type: 'read' }, content: [] }]
]) {
	test(`fix2197: ${label} announces nothing`, async () => {
		const rig = makeRig()
		try {
			rig.inject(node)
			await settle()
			assert.equal(rig.named('message-receipt.update').length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
