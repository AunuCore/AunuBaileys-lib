// fix1990 (HB-736 addendum 5): the SKDM branch refused only
// a false/null distribution ack, so a primitive, array, or
// object ack committed and receipted the stanza as if the
// sender-key chain had installed. Only a void ack is lawful
// now. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

const makeService = (processGroupDistribution) => {
	const distributionProto = buildMessageProto({
		senderKeyDistribution: { groupId: GROUP, distribution: new Uint8Array([9, 9, 9]) }
	})
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: protoBytes }),
		encryptForGroup: async (_groupId, plaintext) => plaintext,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		processGroupDistribution,
		decryptFromPeer: async () => distributionProto,
		decryptFromGroup: async () => buildMessageProto({ text: 'grup' }),
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => {
			sent.push(node)
		},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) }
		},
		state: () => 'registered',
		creds: () => ({ me: { id: ME } })
	}
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [] }
	bus.on('messages.upsert', (e) => events.upserts.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	const inject = async (id) => {
		const node = {
			tag: 'message',
			attrs: { from: PEER, id, type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
		}
		let result
		for (const handler of [...(handlers.get('message') ?? [])]) result = await handler(node)
		return result
	}
	const receipts = () => sent.filter((n) => n.tag === 'receipt')
	return { service, events, inject, receipts }
}

for (const [label, ack] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', Number.NaN], ['array', []], ['object', {}]]) {
	test(`fix1990: a distribution ack of ${label} declines without commit or receipt`, async () => {
		const rig = makeService(async () => ack)
		try {
			await rig.inject('SKDM-1')
			await settle()
			assert.equal(rig.events.upserts.length, 0, 'no commit behind a refused distribution')
			assert.equal(rig.receipts().length, 0, 'no delivery receipt')
			assert.ok(
				rig.events.decryptFailures.some((e) => e.code === 'messages/distribution-failed'),
				`the refusal is announced (saw ${JSON.stringify(rig.events.decryptFailures.map((e) => e.code))})`
			)
		} finally {
			rig.service.dispose()
		}
	})
}

test('fix1990 control: a void distribution ack commits and receipts', async () => {
	const rig = makeService(async () => {})
	try {
		await rig.inject('SKDM-1')
		await waitFor(() => rig.events.upserts.length === 1, 'the distribution commit')
		await settle()
		assert.ok(rig.receipts().length >= 1, 'the delivery receipt leaves')
	} finally {
		rig.service.dispose()
	}
})
