// fix2205 (HB-1069 addendum 29): a tc-token node whose attrs
// or content bytes carried the definitive failure fields
// still attached although the token read was stated failed.
// It now departs tokenless, like the error-only node.
// Fully offline.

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

const tokenNode = (mutate) => {
	const node = {
		tag: 'tctoken',
		attrs: { t: String(Math.floor(Date.now() / 1000)) },
		content: new Uint8Array([1, 2, 3, 4])
	}
	mutate?.(node)
	return node
}
const attachedTokens = (rig) => rig.frames()
	.flatMap((node) => (Array.isArray(node.content) ? node.content : []))
	.filter((child) => child.tag === 'tctoken')

test('fix2205 control: a lawful token node attaches', async () => {
	const rig = makeRig({ port: { buildTcTokenNode: async () => tokenNode() } })
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'TCT2205-C' })
		assert.equal(attachedTokens(rig).length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, answer] of [
	['content bytes with an error field', () => tokenNode((n) => { n.content = withFields(new Uint8Array([1, 2, 3, 4]), { error: 'token read failed' }) })],
	['content bytes with acknowledged false', () => tokenNode((n) => { n.content = withFields(new Uint8Array([1, 2, 3, 4]), { acknowledged: false }) })],
	['attrs with an error field', () => tokenNode((n) => { n.attrs.error = 'token read failed' })],
	['attrs with acknowledged false', () => tokenNode((n) => { n.attrs.acknowledged = false })],
	['an error-only node (contrast)', () => ({ error: 'token read failed' })]
]) {
	test(`fix2205: ${label} departs tokenless`, async () => {
		const rig = makeRig({ port: { buildTcTokenNode: async () => answer() } })
		try {
			await rig.service.send(PEER, { text: 'halo' }, { messageId: 'TCT2205-T' })
			assert.equal(rig.frames().length, 1, 'the stanza still departs')
			assert.equal(attachedTokens(rig).length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
