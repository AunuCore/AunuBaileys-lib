// prod-lid-pn-absent-session-recovery.test.mjs —
// production 2026-12-27: the owner DM arrived LID-addressed
// with sender_pn naming the phone form, encType msg, and BOTH
// slots proved sessionless (altOutcome
// decrypt-failed:signal/no-session:<pn slot>) on 3.1.13. The
// plain load-phase retry receipt to the raw device-spelled
// LID chat form provoked no pre-key re-send across repeated
// attempts, and nothing ever built a session or learned the
// link. The absent-session recovery fetches the claimed
// form's bundle, establishes that slot without any pin reset,
// learns the link, and addresses the bundled retry receipt to
// the claimed account form — bounded per pair and globally,
// because a stanza triggers it.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const PEER_PN = '628222@s.whatsapp.net'
const PEER_LID = '111222333444555@lid'
const PEER_LID_DEVICE = '111222333444555:0@lid'
const PN_SLOT = '628222.0'
const LID_SLOT = 'lid-111222333444555.0'

const u32be = (value) => {
	const out = new Uint8Array(4)
	new DataView(out.buffer).setUint32(0, value)
	return out
}

const u24be = (value) => Uint8Array.of((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff)

const bundleReply = (node, jid) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id ?? 'q1', type: 'result', from: 's.whatsapp.net' },
	content: [
		{
			tag: 'list',
			attrs: {},
			content: [
				{
					tag: 'user',
					attrs: { jid },
					content: [
						{ tag: 'registration', attrs: {}, content: u32be(4242) },
						{ tag: 'type', attrs: {}, content: Uint8Array.of(5) },
						{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
						{
							tag: 'skey',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(11) },
								{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
								{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
							]
						},
						{
							tag: 'key',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(12) },
								{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
							]
						}
					]
				}
			]
		}
	]
})

const makeSvc = ({ sessions = new Set(), decryptable = new Set(), processError, fetchFails = false } = {}) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [], mappingUpdates: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('lid-mapping.update', ({ mappings }) => events.mappingUpdates.push(...mappings))
	const processed = []
	const resets = []
	const queries = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (peerId, bundle) => {
			processed.push({ peerId, bundle })
			if (processError !== undefined) {
				throw processError
			}

			sessions.add(peerId)
			decryptable.add(peerId)
		},
		decryptFromPeer: async (peerId) => {
			if (decryptable.has(peerId)) {
				return buildMessageProto({ text: 'halo' })
			}

			throw new SignalError('no-session', 'no-session')
		},
		decryptFromGroup: async () => { throw new SignalError('no-sender-key', 'no-sender-key') },
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => { resets.push(peerId) },
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(3) }, signature: new Uint8Array(64).fill(5) },
			preKeys: [{ keyId: 12, keyPair: { publicKey: new Uint8Array(32).fill(4) } }]
		}),
		identityKeyPair: async () => ({ publicKey: new Uint8Array(32).fill(2) }),
		registrationId: async () => 42,
		peerSessionInfo: async (peerId) => (sessions.has(peerId) ? { registrationId: 4242, baseKey: 'base-key' } : undefined)
	}
	const identity = new IdentityMap()
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity,
		sendNode: (n) => { sent.push(n) },
		query: async (node) => {
			queries.push(node)
			if (fetchFails) {
				throw new SignalError('iq/error', 'the server refused the bundle fetch')
			}

			const keyNode = node.content?.find((child) => child.tag === 'key')
			return bundleReply(node, keyNode?.attrs?.jid)
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000, lockTimeoutMs: 60 })
	svc.start()
	const inject = async (stanza) => {
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
	}
	const retryReceipts = () => sent.filter((n) => n.tag === 'receipt' && n.attrs?.type === 'retry')

	return { svc, events, sent, inject, identity, processed, resets, queries, retryReceipts }
}

const prodStanza = (id, encType = 'msg') => ({
	tag: 'message',
	attrs: {
		from: PEER_LID_DEVICE,
		id,
		type: 'text',
		sts: '1700000000',
		verified_level: 'high',
		notify: 'Owner',
		verified_name: 'Owner',
		sender_pn: PEER_PN,
		t: '1700000000'
	},
	content: [{ tag: 'enc', attrs: { type: encType }, content: new Uint8Array([3]) }]
})

test('absent-session recovery: production shape fetches, establishes, links, receipts to the PN form', async () => {
	const h = makeSvc()
	try {
		await h.inject(prodStanza('RECOV1'))
		assert.equal(h.events.upserts.length, 0, 'the ratchet stanza itself still cannot decrypt')
		assert.equal(h.events.decryptFailure.length, 1)
		assert.equal(h.events.decryptFailure[0].diagnostics.altOutcome, `decrypt-failed:signal/no-session:${PN_SLOT}`)
		assert.equal(h.queries.length, 1, 'one bundle fetch iq')
		assert.equal(h.queries[0].attrs.xmlns, 'encrypt')
		assert.equal(h.queries[0].content.find((c) => c.tag === 'key')?.attrs?.jid, PEER_PN, 'fetch names the claimed PN device')
		assert.equal(h.processed.length, 1, 'bundle processed once')
		assert.equal(h.processed[0].peerId, PN_SLOT, 'session established in the claimed slot')
		assert.deepEqual(h.resets, [], 'no pin reset')
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned')
		assert.deepEqual(h.events.mappingUpdates, [{ lid: PEER_LID, pn: PEER_PN }])
		const receipts = h.retryReceipts()
		assert.equal(receipts.length, 1)
		assert.equal(receipts[0].attrs.to, PEER_PN, 'retry receipt addressed to the claimed account form, not the LID device form')
		const tags = receipts[0].content.map((c) => c.tag)
		assert.ok(tags.includes('retry') && tags.includes('registration') && tags.includes('keys'), 'receipt carries the session bundle')

		// The peer rebuilds from the receipt bundle and
		// re-sends as a pre-key message under the same LID
		// addressing: canonicalisation now names the PN slot
		// the recovery established, and the message commits.
		await h.inject(prodStanza('RECOV1', 'pkmsg'))
		assert.equal(h.events.upserts.length, 1, 'the pre-key re-send commits')
	} finally {
		h.svc.dispose()
	}
})

test('absent-session recovery: a repeat inside the cooldown fetches nothing and keeps the legacy receipt', async () => {
	// fetchFails keeps both slots absent across the repeat;
	// after a successful recovery the next stanza decrypts
	// instead of reaching the cooldown at all.
	const h = makeSvc({ fetchFails: true })
	try {
		await h.inject(prodStanza('RECOV2A'))
		await h.inject(prodStanza('RECOV2B'))
		assert.equal(h.queries.length, 1, 'cooldown suppresses the second fetch')
		assert.equal(h.processed.length, 0)
		const receipts = h.retryReceipts()
		assert.equal(receipts.length, 2)
		assert.equal(receipts[0].attrs.to, PEER_PN)
		assert.equal(receipts[1].attrs.to, PEER_LID_DEVICE, 'suppressed attempt falls back to the plain load-phase receipt')
	} finally {
		h.svc.dispose()
	}
})

test('absent-session recovery: an identity-changed bundle refusal never resets the pin', async () => {
	const h = makeSvc({ processError: new SignalError('identity-changed', 'identity-changed') })
	try {
		await h.inject(prodStanza('RECOV3'))
		assert.equal(h.processed.length, 1)
		assert.deepEqual(h.resets, [], 'the standing pin is never surrendered to a stanza claim')
		assert.equal(h.identity.pnFor(PEER_LID), undefined, 'no link learned from a refused bundle')
		assert.deepEqual(h.events.mappingUpdates, [])
		const receipts = h.retryReceipts()
		assert.equal(receipts.length, 1)
		assert.equal(receipts[0].attrs.to, PEER_PN, 'the rebuild receipt still goes to the claimed form')
	} finally {
		h.svc.dispose()
	}
})

test('absent-session recovery: a failed fetch still receipts to the claimed form, without a link', async () => {
	const h = makeSvc({ fetchFails: true })
	try {
		await h.inject(prodStanza('RECOV4'))
		assert.equal(h.queries.length, 1)
		assert.equal(h.processed.length, 0)
		assert.equal(h.identity.pnFor(PEER_LID), undefined)
		const receipts = h.retryReceipts()
		assert.equal(receipts.length, 1)
		assert.equal(receipts[0].attrs.to, PEER_PN)
	} finally {
		h.svc.dispose()
	}
})

test('absent-session recovery: the global per-minute ceiling bounds stanza-triggered fetches', async () => {
	const h = makeSvc()
	try {
		for (let i = 0; i < 17; i++) {
			const lid = `1112223334445${String(i).padStart(2, '0')}`
			await h.inject({
				tag: 'message',
				attrs: { from: `${lid}:0@lid`, id: `RECOV5-${i}`, type: 'text', sender_pn: `628333${String(i).padStart(2, '0')}@s.whatsapp.net`, t: '1700000000' },
				content: [{ tag: 'enc', attrs: { type: 'msg' }, content: new Uint8Array([3]) }]
			})
		}

		assert.equal(h.queries.length, 16, 'the seventeenth distinct pair inside one minute fetches nothing')
	} finally {
		h.svc.dispose()
	}
})

test('link learning: sender_pn is learned after a successful decrypt', async () => {
	const h = makeSvc({ sessions: new Set([LID_SLOT]), decryptable: new Set([LID_SLOT]) })
	try {
		await h.inject(prodStanza('RECOV6'))
		assert.equal(h.events.upserts.length, 1)
		assert.equal(h.queries.length, 0, 'no recovery fetch on a decrypt that succeeds')
		assert.equal(h.identity.pnFor(PEER_LID), PEER_PN, 'link learned from sender_pn post-decrypt')
		assert.deepEqual(h.events.mappingUpdates, [{ lid: PEER_LID, pn: PEER_PN }])
	} finally {
		h.svc.dispose()
	}
})
