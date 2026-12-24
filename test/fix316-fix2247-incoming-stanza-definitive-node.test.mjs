// fix2247 (HB-609 addendum 166): a lawful message stanza
// carrying the definitive failure fields on the node, the
// enc child or the ciphertext bytes was still decrypted,
// committed, announced and receipted although the stanza
// stated failure. The node now takes the structural
// unsupported-chat verdict and a definitive enc candidate
// drops at the pin. Fully offline.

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

const stanza = (mutate) => {
	const node = {
		tag: 'message',
		attrs: { from: PEER, id: 'INC2247' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
	}
	mutate?.(node)
	return node
}
const run = async (mutate) => {
	const rig = makeRig()
	rig.inject(stanza(mutate))
	await settle()
	return rig
}

test('fix2247 control: a lawful stanza commits with a delivery receipt', async () => {
	const rig = await run()
	try {
		assert.equal(rig.named('messages.upsert').length, 1)
		assert.equal(rig.named('messages.decrypt-failure').length, 0)
		assert.equal(rig.receipts().length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, mutate, code] of [
	['a node with an error field', (n) => { n.error = 'stanza read failed' }, 'messages/unsupported-chat'],
	['a node with acknowledged false', (n) => { n.acknowledged = false }, 'messages/unsupported-chat'],
	['an enc child with an error field', (n) => { n.content[0].error = 'stanza read failed' }, 'messages/no-enc-node'],
	['ciphertext bytes with acknowledged false', (n) => { n.content[0].content = withFields(new Uint8Array([9, 9, 9]), { acknowledged: false }) }, 'messages/no-enc-node'],
	['a ghost chat (contrast)', (n) => { n.attrs.from = 'abc@s.whatsapp.net' }, 'messages/unsupported-chat']
]) {
	test(`fix2247: ${label} commits nothing and receipts nothing`, async () => {
		const rig = await run(mutate)
		try {
			assert.equal(rig.named('messages.upsert').length, 0)
			assert.equal(rig.named('messages.decrypt-failure').length, 1)
			assert.equal(rig.named('messages.decrypt-failure')[0].payload.code, code)
			assert.equal(rig.receipts().length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
