// fix1985 (HB-1044 addendum 21): the holders-baseline save
// refused only a false/null ack, so a primitive, array, or
// object ack let the group send resolve over a baseline a
// restart would lose. Only a void ack is lawful now.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const makeRig = (saveAck) => {
	let saves = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {
			saves += 1
			return saveAck
		}
	}
	const sent = []
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => sent.push(node),
		sendNodeTracked: async (node) => { sent.push(node) },
		creds: () => ({ me: { id: SELF } }),
		onNode: () => () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const svc = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
	svc.start()
	return { svc, sent, saves: () => saves }
}

for (const [label, ack] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', Number.NaN], ['array', []], ['object', {}]]) {
	test(`fix1985: a holders save ack of ${label} refuses store-failed with no group frame`, async () => {
		const rig = makeRig(ack)
		try {
			await assert.rejects(
				rig.svc.send(GROUP, { text: 'hello' }, { messageId: 'K1901', groupMembers: [MEMBER] }),
				(err) => err.code === 'signal/store-failed'
			)
			assert.equal(rig.sent.filter((node) => node.attrs?.to === GROUP).length, 0, 'no group frame behind a refused baseline')
			assert.ok(rig.saves() > 1, `the transient verdict retried the save (saves=${rig.saves()})`)
		} finally {
			rig.svc.dispose()
		}
	})
}

test('fix1985 control: a void holders save ack still sends the group frame', async () => {
	const rig = makeRig(undefined)
	try {
		await rig.svc.send(GROUP, { text: 'hello' }, { messageId: 'K1901-C', groupMembers: [MEMBER] })
		assert.equal(rig.sent.filter((node) => node.attrs?.to === GROUP).length, 1)
	} finally {
		rig.svc.dispose()
	}
})
