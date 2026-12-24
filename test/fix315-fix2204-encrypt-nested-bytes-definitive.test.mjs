// fix2204 (HB-1004 addendum 393): ciphertext body bytes and
// group distribution bytes carrying the definitive failure
// fields were still framed although the provider stated the
// encrypt/session result failed. They now refuse
// signal/encrypt-failed, like the error-only record.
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

test('fix2204 control: lawful nested bytes frame on both paths', async () => {
	const peerRig = makeRig()
	const groupRig = makeRig()
	try {
		await peerRig.service.send(PEER, { text: 'halo' }, { messageId: 'ENC2204-C' })
		assert.equal(peerRig.frames().length, 1)
		await groupRig.service.send(GROUP, { text: 'grup' }, { groupMembers: [PEER], messageId: 'ENC2204-GC' })
		assert.equal(groupRig.frames().length, 2)
	} finally {
		peerRig.service.dispose()
		groupRig.service.dispose()
	}
})

for (const [label, fields] of [
	['an error field', { error: 'encrypt failed' }],
	['acknowledged false', { acknowledged: false }]
]) {
	test(`fix2204: ciphertext body bytes with ${label} refuse encrypt-failed`, async () => {
		const rig = makeRig({
			signal: { encryptForPeer: async () => ({ kind: 'msg', body: withFields(new Uint8Array([1]), fields) }) }
		})
		try {
			await assert.rejects(
				rig.service.send(PEER, { text: 'halo' }, { messageId: 'ENC2204-T' }),
				(err) => err.code === 'signal/encrypt-failed'
			)
			assert.equal(rig.frames().length, 0)
		} finally {
			rig.service.dispose()
		}
	})

	test(`fix2204: distribution bytes with ${label} refuse encrypt-failed`, async () => {
		const rig = makeRig({
			signal: { createGroupSession: async () => ({ keyId: 1, distributionMessage: withFields(new Uint8Array([1]), fields) }) }
		})
		try {
			await assert.rejects(
				rig.service.send(GROUP, { text: 'grup' }, { groupMembers: [PEER], messageId: 'ENC2204-GT' }),
				(err) => err.code === 'signal/encrypt-failed'
			)
			assert.equal(rig.frames().length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2204 contrast: an error-only encrypt record refuses encrypt-failed', async () => {
	const rig = makeRig({
		signal: { encryptForPeer: async () => ({ error: 'encrypt failed' }) }
	})
	try {
		await assert.rejects(
			rig.service.send(PEER, { text: 'halo' }, { messageId: 'ENC2204-X' }),
			(err) => err.code === 'signal/encrypt-failed'
		)
		assert.equal(rig.frames().length, 0)
	} finally {
		rig.service.dispose()
	}
})
