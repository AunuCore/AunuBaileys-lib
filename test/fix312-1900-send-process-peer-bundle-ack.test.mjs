// fix1900 (HB-614 addendum 27): the send-path bundle
// injections discarded the processPeerBundle ack, so a
// provider answering false/null counted the bundle as
// landed, encrypt still found no session, and the send
// dead-lettered as permanent messages/no-session after one
// attempt. A false/null ack now takes the throw path
// (signal/session-init-failed, transient) so the retry
// budget runs; a void ack stays a landed bundle. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const bundleOf = () => ({
	registrationId: 4242,
	identityKey: new Uint8Array(33).fill(7),
	signedPreKey: { keyId: 1, publicKey: new Uint8Array(33).fill(8), signature: new Uint8Array(64).fill(9) }
})

const makeRig = (bundleAck) => {
	let bundleProcessed = false
	let bundleCalls = 0
	const signal = {
		encryptForPeer: async () => {
			if (!bundleProcessed) {
				throw new SignalError('no-session', 'no session for slot', {})
			}
			return { kind: 'msg', body: buildOutgoing({ text: 'x' }).protoBytes }
		},
		encryptForGroup: async (_g, plaintext) => plaintext,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {
			bundleCalls += 1
			if (bundleAck === undefined) bundleProcessed = true
			return bundleAck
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
	return { svc, sent, bundleCalls: () => bundleCalls }
}

for (const ack of [false, null]) {
	test(`fix1900: a processPeerBundle ack of ${String(ack)} retries as session-init-failed`, async () => {
		const rig = makeRig(ack)
		try {
			await assert.rejects(
				rig.svc.send(PEER, { text: 'x' }, { messageId: 'K1900', peerBundle: bundleOf() }),
				(err) => err.code === 'signal/session-init-failed'
			)
			assert.ok(rig.bundleCalls() > 1, `the transient verdict spent the retry budget (calls=${rig.bundleCalls()})`)
			assert.equal(rig.sent.length, 0, 'no frame behind a refused bundle')
		} finally {
			rig.svc.dispose()
		}
	})
}

test('fix1900 control: a void processPeerBundle ack establishes and sends', async () => {
	const rig = makeRig(undefined)
	try {
		const sent = await rig.svc.send(PEER, { text: 'x' }, { messageId: 'K1900-C', peerBundle: bundleOf() })
		assert.ok(sent.id)
		assert.equal(rig.bundleCalls(), 1)
		assert.equal(rig.sent.length, 1)
	} finally {
		rig.svc.dispose()
	}
})
