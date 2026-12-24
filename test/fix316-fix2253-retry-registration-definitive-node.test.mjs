// fix2253 (HB-609 addendum 167): a lawful registration
// child carrying the definitive failure fields on the child
// or its content bytes was still read as stale-registration
// evidence and reset a healthy peer session before the
// re-send. The candidate now drops; the re-send itself
// still runs, exactly as without a registration. Offline.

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
		peerSessionInfo: async () => (state.sessionReg === undefined ? undefined : { registrationId: state.sessionReg, baseKey: 'AAAA' }),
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

const run = async (mutate) => {
	const rig = makeRig()
	await rig.service.send(PEER, { text: 'tersimpan' }, { messageId: 'REG2253' })
	rig.state.sessionReg = 1111
	const framesBefore = rig.frames().length
	const node = {
		tag: 'receipt',
		attrs: { from: PEER, id: 'REG2253', type: 'retry' },
		content: [{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) }]
	}
	mutate?.(node)
	rig.inject(node)
	await settle()
	return { rig, framesBefore }
}

test('fix2253 control: a lawful stale registration resets and re-sends', async () => {
	const { rig, framesBefore } = await run()
	try {
		assert.ok(rig.state.resets >= 1)
		assert.equal(rig.frames().length, framesBefore + 1)
		assert.equal(rig.named('messages.retry-not-found').length, 0)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, mutate] of [
	['a registration child with an error field', (n) => { n.content[0].error = 'registration read failed' }],
	['registration bytes with acknowledged false', (n) => { n.content[0].content = withFields(beBytes(4242, 4), { acknowledged: false }) }],
	['no registration at all (contrast)', (n) => { n.content = [] }]
]) {
	test(`fix2253: ${label} resets nothing and still re-sends`, async () => {
		const { rig, framesBefore } = await run(mutate)
		try {
			assert.equal(rig.state.resets, 0)
			assert.equal(rig.frames().length, framesBefore + 1)
			assert.equal(rig.named('messages.retry-not-found').length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
