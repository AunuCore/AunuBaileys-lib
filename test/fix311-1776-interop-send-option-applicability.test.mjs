// fix311-1776 — HB-809 addendum 10: the send-option
// applicability gate folded interop into 'other', so a
// caller-supplied peerBundle / peerDevices / ownDevices for an
// interop target was refused as inapplicable although the 1:1
// branch reads all three for interop exactly as for PN/LID.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const INTEROP = '7-628222@interop'
const GROUP = '120363091111111111@g.us'

const bundleOf = () => ({
	registrationId: 4242,
	identityKey: new Uint8Array(33).fill(7),
	signedPreKey: { keyId: 1, publicKey: new Uint8Array(33).fill(8), signature: new Uint8Array(64).fill(9) }
})

const makeRig = () => {
	let bundleProcessed = false
	const bundleCalls = []
	const signal = {
		encryptForPeer: async (slot) => {
			if (slot.startsWith('7-628222') && !bundleProcessed) {
				throw new SignalError('no-session', 'no session for slot', {})
			}
			return { kind: 'msg', body: buildOutgoing({ text: 'x' }).protoBytes }
		},
		encryptForGroup: async (_g, plaintext) => plaintext,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (slot, bundle) => {
			bundleCalls.push(slot)
			assert.equal(bundle.registrationId, 4242, 'the supplied bundle reaches the provider')
			bundleProcessed = true
		},
		decryptFromPeer: async () => buildOutgoing({ text: 'x' }).protoBytes,
		decryptFromGroup: async () => buildOutgoing({ text: 'x' }).protoBytes,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const sent = []
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (n) => { sent.push(n) }, // fix1983: void ack; push() number is a refused primitive ack
		onNode: () => () => {},
		creds: () => ({ me: { id: ME } }),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const svc = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: async () => {} })
	svc.start()
	return { svc, sent, bundleCalls }
}

test('fix1776: a supplied peerBundle establishes the interop session', async () => {
	const rig = makeRig()
	try {
		const sent = await rig.svc.send(INTEROP, { text: 'x' }, { messageId: 'K1776-B', peerBundle: bundleOf() })
		assert.ok(sent.id, 'the interop send resolves through the supplied bundle')
		assert.deepEqual(rig.bundleCalls, ['7-628222.0'], 'the bundle was consulted for the interop slot')
	} finally {
		rig.svc.dispose()
	}
})

test('fix1776: explicit peerDevices / ownDevices apply to an interop target', async () => {
	const rig = makeRig()
	try {
		// Establish first so the fan-out encrypts succeed.
		await rig.svc.send(INTEROP, { text: 'x' }, { messageId: 'K1776-E', peerBundle: bundleOf() })
		const byDevices = await rig.svc.send(INTEROP, { text: 'x' }, { messageId: 'K1776-D', peerDevices: [INTEROP, '7-628222:2@interop'] })
		assert.ok(byDevices.id, 'peerDevices fan-out applies to interop')
		const byOwn = await rig.svc.send(INTEROP, { text: 'x' }, { messageId: 'K1776-O', ownDevices: [ME] })
		assert.ok(byOwn.id, 'ownDevices applies to an interop target')
	} finally {
		rig.svc.dispose()
	}
})

test('fix1776 control: peerBundle on a group is still inapplicable', async () => {
	const rig = makeRig()
	try {
		await assert.rejects(
			rig.svc.send(GROUP, { text: 'x' }, { messageId: 'K1776-G', groupMembers: ['628111@s.whatsapp.net'], peerBundle: bundleOf() }),
			(error) => error.code === 'messages/invalid-input'
		)
	} finally {
		rig.svc.dispose()
	}
})
