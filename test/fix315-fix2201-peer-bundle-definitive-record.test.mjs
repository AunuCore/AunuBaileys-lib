// fix2201 (HB-636 addendum 60): a supplied peer bundle (or
// its nested signed/one-time pre-key record) carrying the
// definitive failure fields was still injected although the
// material was stated failed. It now contributes nothing,
// exactly like no bundle supplied: no injection, and the
// no-session verdict stands. Fully offline.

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

const bundleOf = (fields = {}) => ({
	registrationId: 4242,
	identityKey: new Uint8Array(33).fill(7),
	signedPreKey: { keyId: 1, publicKey: new Uint8Array(33).fill(8), signature: new Uint8Array(64).fill(9) },
	...fields
})
const bundleRig = () => {
	let rig
	rig = makeRig({
		signal: {
			encryptForPeer: async () => {
				if (!rig.state.bundleProcessed) throw new SignalError('no-session', 'no session for slot')
				return { kind: 'msg', body: new Uint8Array([1]) }
			}
		}
	})
	return rig
}

test('fix2201 control: a lawful supplied bundle is injected and sends', async () => {
	const rig = bundleRig()
	try {
		await rig.service.send(PEER, { text: 'x' }, { messageId: 'BND2201-C', peerBundle: bundleOf() })
		assert.equal(rig.state.injections, 1)
		assert.equal(rig.frames().length, 1)
	} finally {
		rig.service.dispose()
	}
})

for (const [label, peerBundle] of [
	['a bundle with an error field', bundleOf({ error: 'bundle read failed' })],
	['a bundle with acknowledged false', bundleOf({ acknowledged: false })],
	['a signedPreKey with an error field', bundleOf({ signedPreKey: { keyId: 1, publicKey: new Uint8Array(33).fill(8), signature: new Uint8Array(64).fill(9), error: 'bundle read failed' } })],
	['a oneTimePreKey with acknowledged false', bundleOf({ oneTimePreKey: { keyId: 2, publicKey: new Uint8Array(33).fill(10), acknowledged: false } })],
	['no bundle at all (contrast)', undefined]
]) {
	test(`fix2201: ${label} injects nothing and refuses no-session`, async () => {
		const rig = bundleRig()
		try {
			await assert.rejects(
				rig.service.send(PEER, { text: 'x' }, { messageId: 'BND2201-T', ...(peerBundle !== undefined ? { peerBundle } : {}) }),
				(err) => err.code === 'messages/no-session' || err.code === 'content/invalid-shape' // fix2481 snapshot gate refuses definitive bundles first
			)
			assert.equal(rig.state.injections, 0)
			assert.equal(rig.frames().length, 0)
		} finally {
			rig.service.dispose()
		}
	})
}
