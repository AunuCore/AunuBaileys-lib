// fix2177 (HB-1044 addendum 24): a holders snapshot whose
// nested holders/previousHolders/holderAccounts array carried
// the definitive failure fields was trusted as the departure
// baseline although that list's read was stated failed. Each
// nested list now refuses invalid-holders-snapshot, like the
// error-only snapshot. Fully offline.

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

const groupSend = (rig) => rig.service.send(GROUP, { text: 'grup' }, { groupMembers: [PEER], messageId: 'HLD2177' })

test('fix2177 control: a lawful nested holder list sends without redistribution', async () => {
	const rig = makeRig({ holdersAnswer: { keyId: 1, holders: ['628222.0'], previousHolders: [], holderAccounts: ['628222'] } })
	try {
		await groupSend(rig)
		assert.equal(rig.frames().length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, holdersAnswer] of [
	['holders array with an error field', { keyId: 1, holders: withFields(['628222.0'], { error: 'holders read failed' }) }],
	['holders array with acknowledged false', { keyId: 1, holders: withFields(['628222.0'], { acknowledged: false }) }],
	['previousHolders array with an error field', { keyId: 1, holders: ['628222.0'], previousHolders: withFields([], { error: 'holders read failed' }) }],
	['holderAccounts array with acknowledged false', { keyId: 1, holders: ['628222.0'], holderAccounts: withFields(['628222'], { acknowledged: false }) }],
	['an error-only snapshot (contrast)', { error: 'holders read failed' }]
]) {
	test(`fix2177: ${label} refuses invalid-holders-snapshot`, async () => {
		const rig = makeRig({ holdersAnswer })
		try {
			await assert.rejects(groupSend(rig), (err) => err.code === 'messages/invalid-holders-snapshot')
			assert.equal(rig.frames().length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix2177 contrast: no snapshot at all distributes and sends', async () => {
	const rig = makeRig({ holdersAnswer: undefined })
	try {
		await groupSend(rig)
		assert.equal(rig.frames().length, 2)
	} finally {
		rig.service.dispose()
	}
})
