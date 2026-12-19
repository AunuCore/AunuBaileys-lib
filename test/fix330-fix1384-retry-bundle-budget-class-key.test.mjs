// fix1384 (HB-684 addendum 8): the 1:1 retry-receipt
// bundle-injection budget keyed on the bare peer name,
// so an unlinked LID peer and a phone-number peer with
// the same digits shared one budget, its exhausted
// flag, and its refunds. Five unanswered LID bundle
// receipts starved the PN peer's legitimate recovery
// injection. The budget now keys on the
// class-qualified canonical peer name.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PN_PEER = '628222@s.whatsapp.net'
const LID_PEER = '628222@lid'

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const bundleChildren = () => [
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
			},
			{
				tag: 'prekey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
				]
			}
		]
	}
]

const makeSvc = () => {
	const bus = new TypedBus()
	const events = { budgetExhausted: [] }
	bus.on('messages.retry-bundle-budget-exhausted', (p) => events.budgetExhausted.push(p))
	const handlers = new Map()
	const landed = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (peerId) => {
			landed.push(peerId)
		},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, landed, inject }
}

const bundleReceipt = (from, id) => ({ tag: 'receipt', attrs: { from, id, type: 'retry' }, content: bundleChildren() })

test('fix1384: an unlinked LID peer and a same-digits PN peer hold separate bundle budgets', async () => {
	const h = makeSvc()
	try {
		for (let i = 1; i <= 5; i += 1) {
			await h.inject(bundleReceipt(LID_PEER, `F1384-L${i}`))
		}
		assert.deepEqual(h.landed, ['lid-628222.0', 'lid-628222.0', 'lid-628222.0', 'lid-628222.0', 'lid-628222.0'], 'five LID injections land under the LID slot')

		await h.inject(bundleReceipt(LID_PEER, 'F1384-L6'))
		assert.equal(h.landed.length, 5, 'the sixth LID injection is refused by its own budget')
		assert.deepEqual(h.events.budgetExhausted.map((e) => e.peerId), ['lid-628222'], 'the exhaustion names the LID-class budget')

		await h.inject(bundleReceipt(PN_PEER, 'F1384-P1'))
		assert.deepEqual(h.landed.slice(5), ['628222.0'], 'the PN peer still injects: its budget was never shared')
	} finally {
		h.svc.dispose()
	}
})

test('fix1384 control: a different-digits LID peer never touches the PN budget', async () => {
	const h = makeSvc()
	try {
		for (let i = 1; i <= 5; i += 1) {
			await h.inject(bundleReceipt('628333@lid', `F1384-C${i}`))
		}
		await h.inject(bundleReceipt(PN_PEER, 'F1384-CP1'))
		assert.ok(h.landed.includes('628222.0'), 'the PN injection lands')
	} finally {
		h.svc.dispose()
	}
})
