// fix2196 (HB-1038 addendum 19): bot secret bytes carrying
// the definitive failure fields still opened the msmsg
// payload although the resolver stated the secret read
// failed. They now answer unavailable, like a non-bytes or
// undefined answer: no meta-ai event, no receipt. Offline.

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

const botSecret = new Uint8Array(32).fill(7)
const botNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER, id, type: 'text' },
	content: [{
		tag: 'msmsg',
		attrs: {},
		content: encryptMsmsgBotMessage({
			plaintext: buildMessageProto({ text: 'bot says hi' }),
			secret: botSecret,
			iv: new Uint8Array(12).fill(3),
			messageId: id,
			targetJid: SELF
		})
	}]
})
const receipts = (rig) => rig.sent.filter((node) => node.tag === 'receipt')

test('fix2196 control: lawful secret bytes open the payload and receipt it', async () => {
	const rig = makeRig({ options: { botMessageSecret: () => new Uint8Array(botSecret) } })
	try {
		rig.inject(botNode('BOT2196-C'))
		await settle(120)
		assert.equal(rig.named('messages.meta-ai').length, 1)
		assert.equal(receipts(rig).length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, answer] of [
	['secret bytes with an error field', () => withFields(new Uint8Array(botSecret), { error: 'secret read failed' })],
	['secret bytes with acknowledged false', () => withFields(new Uint8Array(botSecret), { acknowledged: false })],
	['an undefined answer (contrast)', () => undefined],
	['an error-only record (contrast)', () => ({ error: 'secret read failed' })]
]) {
	test(`fix2196: ${label} opens nothing and receipts nothing`, async () => {
		const rig = makeRig({ options: { botMessageSecret: answer } })
		try {
			rig.inject(botNode('BOT2196-T'))
			await settle(120)
			assert.equal(rig.named('messages.meta-ai').length, 0)
			assert.equal(receipts(rig).length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
