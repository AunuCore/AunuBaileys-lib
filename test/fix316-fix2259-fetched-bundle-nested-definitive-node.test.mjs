// fix2259 (HB-1056 addendum 9): a lawful bundle iq answer
// carrying the definitive failure fields on its list, user
// or registration node, on the registration content bytes,
// or on a content array still parsed into the bundle that
// builds the peer session. Each definitive candidate now
// drops, exactly like a ghost user. Fully offline.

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

const bundleReply = (mutate) => {
	const reply = {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{
			tag: 'list',
			attrs: {},
			content: [{
				tag: 'user',
				attrs: { jid: PEER },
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
			}]
		}]
	}
	mutate?.(reply)
	return reply
}
const run = (mutate) => makeRig({ port: { query: async () => bundleReply(mutate) } })

test('fix2259 control: a lawful bundle answer parses', async () => {
	const rig = run()
	try {
		const bundle = await rig.service.fetchPeerBundle(PEER)
		assert.equal(bundle.registrationId, 4242)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, mutate] of [
	['a list node with an error field', (r) => { r.content[0].error = 'bundle read failed' }],
	['a user node with acknowledged false', (r) => { r.content[0].content[0].acknowledged = false }],
	['a registration node with an error field', (r) => { r.content[0].content[0].content[0].error = 'bundle read failed' }],
	['registration bytes with acknowledged false', (r) => { r.content[0].content[0].content[0].content = withFields(beBytes(4242, 4), { acknowledged: false }) }],
	['a user content array with an error field', (r) => { r.content[0].content[0].content = withFields([...r.content[0].content[0].content], { error: 'bundle read failed' }) }],
	['a reply content array with acknowledged false', (r) => { r.content = withFields([...r.content], { acknowledged: false }) }],
	['a ghost user (contrast)', (r) => { r.content[0].content[0].attrs.jid = '628999@s.whatsapp.net' }]
]) {
	test(`fix2259: ${label} parses to no bundle`, async () => {
		const rig = run(mutate)
		try {
			await assert.rejects(
				rig.service.fetchPeerBundle(PEER),
				(err) => err.code === 'messages/bundle-fetch-failed'
			)
		} finally {
			rig.service.dispose()
		}
	})
}
