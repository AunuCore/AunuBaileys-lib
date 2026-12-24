// fix2252 (HB-1043 addendum 58): a lawful error ack
// carrying the definitive failure fields on the node or its
// error child still emitted messages.send-rejected and
// dead-lettered, burning the one-time rejection verdict,
// although the ack stated failure. It is now ignored whole
// like a foreign-class ack, so a later lawful error ack
// still surfaces. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'

const SELF = '628111@s.whatsapp.net'
const SELF_D1 = '628111:1@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_D1 = '628222:1@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))
const withFields = (value, fields) => Object.assign(value, fields)
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const makeRig = ({ signal: signalPatch = {}, port: portPatch = {}, options = {} } = {}) => {
	const state = { injections: 0, bundleProcessed: false, failEncrypt: false, resets: 0, encryptSlots: [], sessionReg: undefined }
	const signal = {
		encryptForPeer: async (peerId) => {
			state.encryptSlots.push(peerId)
			if (state.failEncrypt && !state.bundleProcessed) throw new SignalError('no-session', 'no session for slot')
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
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
		resetPeer: async () => { state.resets += 1 },
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => (state.sessionReg === undefined ? undefined : { registrationId: state.sessionReg }),
		loadMessageSecret: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...signalPatch
	}
	const sent = []
	const handlers = new Map()
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.update', 'messages.meta-ai', 'messages.decrypt-failure', 'messages.retry-not-found', 'messages.send-rejected', 'messages.dead-letter']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}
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
		...portPatch
	}
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		groupParticipants: async () => [PEER],
		...options
	})
	service.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	const frames = () => sent.filter((node) => node.tag === 'message')
	const receipts = () => sent.filter((node) => node.tag === 'receipt')
	const named = (name) => events.filter((event) => event.name === name)
	return { service, sent, state, events, inject, frames, receipts, named, store }
}

const ackError = (mutate) => {
	const node = {
		tag: 'ack',
		attrs: { class: 'message', id: 'ACK2252', from: PEER, t: '1700000000' },
		content: [{ tag: 'error', attrs: { code: '463', text: 'unreachable' } }]
	}
	mutate?.(node)
	return node
}
const run = async (mutate) => {
	const rig = makeRig()
	await rig.service.send(PEER, { text: 'halo' }, { messageId: 'ACK2252' })
	rig.inject(ackError(mutate))
	await settle()
	return rig
}

test('fix2252 control: a lawful error ack rejects and dead-letters', async () => {
	const rig = await run()
	try {
		assert.equal(rig.named('messages.send-rejected').length, 1)
		assert.equal(rig.named('messages.dead-letter').length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, mutate] of [
	['an ack node with an error field', (n) => { n.error = 'ack read failed' }],
	['an ack node with acknowledged false', (n) => { n.acknowledged = false }],
	['an error child with an error field', (n) => { n.content[0].error = 'ack read failed' }]
]) {
	test(`fix2252: ${label} surfaces nothing and burns no verdict`, async () => {
		const rig = await run(mutate)
		try {
			assert.equal(rig.named('messages.send-rejected').length, 0)
			assert.equal(rig.named('messages.dead-letter').length, 0)
			rig.inject(ackError())
			await settle()
			assert.equal(rig.named('messages.send-rejected').length, 1)
			assert.equal(rig.named('messages.dead-letter').length, 1)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2252 contrast: a clean ack surfaces nothing', async () => {
	const rig = makeRig()
	try {
		await rig.service.send(PEER, { text: 'halo' }, { messageId: 'ACK2252' })
		rig.inject({ tag: 'ack', attrs: { class: 'message', id: 'ACK2252', from: PEER, t: '1700000000' } })
		await settle()
		assert.equal(rig.named('messages.send-rejected').length, 0)
		assert.equal(rig.named('messages.dead-letter').length, 0)
	} finally {
		rig.service.dispose()
	}
})
