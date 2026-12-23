// fix311-1775 — HB-549 addendum 23: the group-distribution
// candidate walk tried the canonical/member legacy slots and
// the alternate-form per-device slot, but never the alternate
// form's legacy slot. A member whose only session sat in
// lid-<digits>.1 got no distribution (no-session dead letter)
// while a DM to the same peer encrypted through that slot.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService, MemoryMessageStore } from '../dist/esm/services/messages.js'

const ME = '628999@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'
const PEER_LID = '777111@lid'
const GROUP = '120363091111111111@g.us'

const makeRig = (healthySlot) => {
	const tried = []
	const signal = {
		encryptForPeer: async (slot) => {
			tried.push(slot)
			if (slot !== healthySlot) throw new SignalError('no-session', 'no session for slot', {})
			return { kind: 'msg', body: buildOutgoing({ text: 'x' }).protoBytes }
		},
		encryptForGroup: async (_g, plaintext) => plaintext,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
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
	port.identity.link(PEER, PEER_LID)
	const svc = new MessagesService(port, new TypedBus(), { store: new MemoryMessageStore(), sleep: async () => {} })
	svc.start()
	return { svc, sent, tried }
}

test('fix1775: group distribution reaches the alternate-form legacy slot', async () => {
	const rig = makeRig('lid-777111.1')
	try {
		const sent = await rig.svc.send(GROUP, { text: 'x' }, { messageId: 'K1775-G', groupMembers: [PEER] })
		assert.ok(sent.id, 'the group send resolves through the alternate legacy slot')
		assert.ok(rig.tried.includes('lid-777111.1'), `the alternate legacy slot was tried (tried ${rig.tried})`)
	} finally {
		rig.svc.dispose()
	}
})

test('fix1775 control: canonical legacy slot still distributes', async () => {
	const rig = makeRig('628111.1')
	try {
		const sent = await rig.svc.send(GROUP, { text: 'x' }, { messageId: 'K1775-C', groupMembers: [PEER] })
		assert.ok(sent.id)
	} finally {
		rig.svc.dispose()
	}
})
