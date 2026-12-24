// fix2199 (HB-614 addendum 31): a retry-receipt bundle whose
// keys/identity/skey node or identity content bytes carried
// the definitive failure fields was still injected although
// the material was stated failed. Each definitive candidate
// now contributes nothing, like a bundle-less receipt, so
// no session is rebuilt from it. Fully offline.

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

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}
const bundleReceipt = (id, mutate) => {
	const node = {
		tag: 'receipt',
		attrs: { from: PEER, id, type: 'retry' },
		content: [
			{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
			{
				tag: 'keys',
				attrs: {},
				content: [
					{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
					{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
					{
						tag: 'skey',
						attrs: {},
						content: [
							{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
							{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
							{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
						]
					}
				]
			}
		]
	}
	mutate?.(node)
	return node
}
const runReceipt = async (mutate) => {
	let rig
	rig = makeRig({
		signal: {
			encryptForPeer: async (_peer, plaintext) => {
				if (rig.state.failEncrypt) throw new SignalError('no-session', 'no session for peer')
				return { kind: 'pkmsg', body: plaintext }
			}
		}
	})
	const sent = await rig.service.send(PEER, { text: 'tersimpan' })
	rig.state.failEncrypt = true
	rig.inject(bundleReceipt(sent.id, mutate))
	await settle(120)
	return rig
}

test('fix2199 control: a lawful bundle is injected', async () => {
	const rig = await runReceipt()
	try {
		assert.equal(rig.state.injections, 1)
		assert.equal(rig.named('messages.receipt-failed').length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, mutate] of [
	['a keys node with an error field', (n) => { n.content[1].error = 'bundle read failed' }],
	['an identity node with acknowledged false', (n) => { n.content[1].content[1].acknowledged = false }],
	['identity content bytes with an error field', (n) => { n.content[1].content[1].content = withFields(new Uint8Array(32).fill(7), { error: 'bundle read failed' }) }],
	['an skey node with an error field', (n) => { n.content[1].content[2].error = 'bundle read failed' }],
	['no keys at all (contrast)', (n) => { n.content = [n.content[0]] }]
]) {
	test(`fix2199: ${label} injects nothing`, async () => {
		const rig = await runReceipt(mutate)
		try {
			assert.equal(rig.state.injections, 0)
			assert.equal(rig.named('messages.retry-unresolvable').length, 1)
		} finally {
			rig.service.dispose()
		}
	})
}
