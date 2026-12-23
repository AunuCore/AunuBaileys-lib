// fix320-f.test.mjs — batch 3.0.20 cluster F (items 81-100) regressions.
// Fully offline against stubs / the in-memory signal store / the
// fake-server rig.
//
// - HB-688 add. 1: ghost chat/sender domains committed + receipted.
// - HB-1013 add. 1: JID-shaped usernames stored in the message key.
// - HB-614 add. 15: retry receipts from non-user domains injected bundles.
// - HB-723 add. 1: receipt/mediaretry updates echoed ghost domains/types.
// - HB-746 add. 3: send() framed ghost targets.
// - HB-762 add. 1: non-user groupMembers received sender-key distributions.
// - HB-953 add. 1: mentions/quoted/message-key ghost domains encoded verbatim.
// - HB-765 add. 4: reactToMessage accepted non-channel targets.
// - HB-1033 add. 1: switch-channel reentrancy discarded/froze the QR chain.
// - HB-1035 add. 3: core ack echoed ghost domains/types verbatim.
// - HB-1032 add. 1: companion primary_hello had no `from` binding.
// - HB-1018 add. 32: ghost me.id passed the creds boundary.
// - HB-636 add. 18: open-session invariant unenforced by the shape guard.
// - HB-913 add. 4: reseed pin sweep enumerated once.
// - HB-905 add. 2: peerSessionInfo disagreed with the engine's open session.
// - HB-1018 add. 33: ghost groupId/reusePeerId domains.
// - HB-657 add. 5: pending-invite payload fields unbound.
// - HB-888 add. 3: metadata id/role/muteState unbound.
// - HB-1004 add. 87: shadow IV/targetJid in encryptMsmsgBotMessage.
// - HB-1007 add. 7: postStatus metadata identity unbound.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { generateX25519KeyPair, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/index.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { decryptMsmsgBotMessage, encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterService, parseNewsletterMetadata, parseNewsletterPendingInvites } from '../dist/esm/services/newsletter.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'
import { startFakeServer } from './helpers/fake-server.mjs'

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so the base64 fixture pairs are genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}

const GROUP = '120363000@g.us'
const PEER = '628222@s.whatsapp.net'
const SELF = '628111@s.whatsapp.net'
const CHANNEL = '120363111@newsletter'
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err && err.code === code
const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const codeOfAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

// ---- messages harness (fix319-b pattern) -----------------------------------

const makeService = (options = {}) => {
	const bus = new TypedBus()
	const events = { receipts: [], media: [], decryptFailure: [], retryNotFound: [], upserts: [] }
	bus.on('message-receipt.update', (p) => events.receipts.push(p))
	bus.on('messages.media-update', (p) => events.media.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.retry-not-found', (p) => events.retryNotFound.push(p))
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	const handlers = new Map()
	const sent = []
	const bundlePeers = []
	let decryptCalls = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (peer) => bundlePeers.push(peer),
		decryptFromPeer: async () => {
			decryptCalls += 1
			return buildMessageProto({ text: 'halo' })
		},
		decryptFromGroup: async () => {
			decryptCalls += 1
			return buildMessageProto({ text: 'halo' })
		},
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => {
			sent.push(node)
			return undefined
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	return { svc, events, inject, sent, bundlePeers, decryptCalls: () => decryptCalls }
}

const encMsg = (attrs) => ({
	tag: 'message',
	attrs: { type: 'text', ...attrs },
	content: [{ tag: 'enc', attrs: { v: '2', type: attrs.from?.endsWith('@g.us') ? 'skmsg' : 'msg' }, content: new Uint8Array([1]) }]
})

// ---- HB-688 addendum 1 ------------------------------------------------------

test('HB-688 add. 1: ghost chat/sender domains commit nothing and draw no receipt', async () => {
	const h = makeService()
	try {
		h.inject(encMsg({ from: '999@evil.example', id: 'T1' }))
		h.inject(encMsg({ from: GROUP, participant: '120363999@newsletter', id: 'T2' }))
		h.inject(encMsg({ from: 'status@broadcast', participant: GROUP, id: 'T3' }))
		await settle()
		assert.equal(h.events.upserts.length, 0, 'no ghost commit')
		assert.equal(h.decryptCalls(), 0, 'no ghost decrypt')
		assert.equal(h.sent.filter((n) => n.tag === 'receipt').length, 0, 'no ghost receipt')
		assert.deepEqual(
			h.events.decryptFailure.map((e) => e.code),
			['messages/unsupported-chat', 'messages/missing-participant', 'messages/missing-participant']
		)
		// Newsletter plaintext with a ghost participant falls back to the channel author.
		h.inject({
			tag: 'message',
			attrs: { from: CHANNEL, participant: GROUP, id: 'T4', server_id: 'S4' },
			content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'post' }) }]
		})
		await settle()
		assert.equal(h.events.upserts.length, 1)
		assert.equal(h.events.upserts[0].message.from, CHANNEL, 'channel is the author, never the ghost participant')
		// Control: a normal peer commits and receipts.
		h.inject(encMsg({ from: PEER, id: 'C1' }))
		await settle()
		assert.equal(h.events.upserts.length, 2)
		assert.equal(h.events.upserts[1].message.from, PEER)
		assert.ok(h.sent.some((n) => n.tag === 'receipt' && n.attrs.to === PEER), 'control receipt sent')
		// Control: the recorded interop form is a real chat domain and still commits.
		h.inject(encMsg({ from: '2-628333@interop', id: 'C2' }))
		await settle()
		assert.equal(h.events.upserts.length, 3)
		assert.equal(h.events.upserts[2].message.from, '2-628333@interop')
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-1013 addendum 1 -----------------------------------------------------

test('HB-1013 add. 1: JID-shaped usernames are omitted from the message key', async () => {
	const h = makeService()
	try {
		h.inject(encMsg({ from: PEER, id: 'U1', username: 'victim@g.us' }))
		h.inject(encMsg({ from: GROUP, participant: PEER, id: 'U2', participant_username: '999888@newsletter' }))
		h.inject(encMsg({ from: PEER, id: 'U3', username: 'alice_1' }))
		await settle()
		assert.equal(h.events.upserts.length, 3)
		assert.equal(h.events.upserts[0].message.remoteJidUsername, undefined)
		assert.equal(h.events.upserts[1].message.participantUsername, undefined)
		assert.equal(h.events.upserts[2].message.remoteJidUsername, 'alice_1', 'control username kept')
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-614 addendum 15 -----------------------------------------------------

const retryBundleChildren = () => [
	{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 0, 7]) },
	{
		tag: 'keys',
		attrs: {},
		content: [
			{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
			{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(3) },
			{
				tag: 'skey',
				attrs: {},
				content: [
					{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 1]) },
					{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(4) },
					{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(5) }
				]
			}
		]
	}
]

test('HB-614 add. 15: retry receipts from non-user domains inject no bundle', async () => {
	const h = makeService()
	try {
		h.inject({ tag: 'receipt', attrs: { from: CHANNEL, id: 'R1', type: 'retry' }, content: retryBundleChildren() })
		h.inject({ tag: 'receipt', attrs: { from: 'status@broadcast', id: 'R2', type: 'retry' }, content: retryBundleChildren() })
		await settle()
		assert.deepEqual(h.bundlePeers, [], 'no ghost bundle injection')
		assert.equal(h.events.retryNotFound.length, 2, 'drops are observable')
		// Control: a user peer's bundle is injected.
		h.inject({ tag: 'receipt', attrs: { from: PEER, id: 'R3', type: 'retry' }, content: retryBundleChildren() })
		await settle()
		assert.deepEqual(h.bundlePeers, ['628222.0'], 'control bundle injected for the peer (HB-1045: the requesting device session slot)')
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-723 addendum 1 ------------------------------------------------------

test('HB-723 add. 1: receipt/mediaretry updates bind chat, participant and type', async () => {
	const h = makeService()
	try {
		// No stated type: delivery is the absent-type form.
		// (A stated unrecorded type earns no emit at all —
		// HB-723 add. 8, pinned by D5 below.)
		h.inject({ tag: 'receipt', attrs: { from: CHANNEL, participant: GROUP, id: 'D1' }, content: [] })
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, id: 'D2' },
			content: [
				{
					tag: 'participants',
					attrs: {},
					content: [
						{ tag: 'participant', attrs: { key: CHANNEL, message_id: 'M1' }, content: [] },
						{ tag: 'participant', attrs: { key: PEER, message_id: 'M2' }, content: [] }
					]
				}
			]
		})
		h.inject({ tag: 'receipt', attrs: { from: '999@evil.example', participant: GROUP, id: 'D3', type: 'mediaretry' }, content: [] })
		h.inject({ tag: 'receipt', attrs: { from: GROUP, participant: GROUP, id: 'D4', type: 'read' }, content: [] })
		// D5: a stated unrecorded type earns no emit (add. 8).
		h.inject({ tag: 'receipt', attrs: { from: GROUP, id: 'D5', type: 'bogus-type' }, content: [] })
		await settle()
		// D1: channel chat is known, but the ghost participant is unbound -> omitted.
		assert.deepEqual(h.events.receipts[0].receipts, [{ chatId: CHANNEL, messageId: 'D1' }])
		// D2: ghost entry key skipped, valid entry kept.
		assert.deepEqual(h.events.receipts[1].receipts, [{ chatId: GROUP, messageId: 'M2', participant: PEER }])
		// D3: ghost mediaretry chat draws no update.
		assert.equal(h.events.media.length, 0)
		// D4 control: read type kept, ghost participant omitted.
		assert.deepEqual(h.events.receipts[2].receipts, [{ chatId: GROUP, messageId: 'D4', type: 'read' }])
		// D5: no fourth receipt event.
		assert.equal(h.events.receipts.length, 3)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-746 addendum 3 ------------------------------------------------------

test('HB-746 add. 3: send() refuses ghost targets before framing anything', async () => {
	const h = makeService()
	try {
		for (const target of ['999@evil.example', 'hello', 'abc@s.whatsapp.net', 'abc@g.us', 'abc@newsletter']) {
			assert.equal(await codeOfAsync(() => h.svc.send(target, { text: 'x' })), 'messages/invalid-target', target)
		}
		assert.equal(h.sent.length, 0, 'nothing framed for ghost targets')
		// Controls: digit peer / group / channel sends resolve.
		await h.svc.send(PEER, { text: 'peer' })
		await h.svc.send(GROUP, { text: 'group' }, { groupMembers: [PEER] })
		await h.svc.send(CHANNEL, { text: 'channel' })
		assert.ok(h.sent.some((n) => n.attrs?.to === PEER))
		assert.ok(h.sent.some((n) => n.attrs?.to === GROUP))
		assert.ok(h.sent.some((n) => n.attrs?.to === CHANNEL))
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-762 addendum 1 ------------------------------------------------------

test('HB-762 add. 1: non-user groupMembers receive no sender-key distribution', async () => {
	const h = makeService()
	try {
		for (const member of [CHANNEL, GROUP, '777@evil.example']) {
			assert.equal(
				await codeOfAsync(() => h.svc.send(GROUP, { text: 'x' }, { groupMembers: [member] })),
				'messages/invalid-input',
				member
			)
		}
		assert.equal(h.sent.length, 0, 'no distribution framed')
		// Control: a user member is distributed to.
		await h.svc.send(GROUP, { text: 'x' }, { groupMembers: [PEER] })
		assert.ok(h.sent.some((n) => n.attrs?.to === PEER), 'distribution reached the user member')
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-953 addendum 1 ------------------------------------------------------

test('HB-953 add. 1: mentions, quoted keys and message keys bind their domains', () => {
	for (const mention of ['victim@g.us', '999888@newsletter', '777@evil.example', 'no-at']) {
		assert.equal(codeOf(() => buildMessageProto({ extendedText: { text: 'x', mentions: [mention] } })), 'content/invalid-mentions', mention)
	}
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'x', quoted: { id: 'Q1', chat: '777@evil.example', sender: PEER } } })),
		'content/invalid-quote-key'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'x', quoted: { id: 'Q1', chat: GROUP, sender: GROUP } } })),
		'content/invalid-quote-key'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ reaction: { key: { chat: '777@evil.example', id: 'M1' }, text: '👍' } })),
		'content/invalid-message-key'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ reaction: { key: { chat: GROUP, id: 'M1', participant: CHANNEL }, text: '👍' } })),
		'content/invalid-message-key'
	)
	// Controls round-trip.
	const parsed = parseMessageProto(buildMessageProto({ extendedText: { text: 'x', mentions: [PEER], quoted: { id: 'Q1', chat: GROUP, sender: PEER } } }))
	assert.deepEqual(parsed.content.extendedText.mentions, [PEER])
	const reaction = parseMessageProto(buildMessageProto({ reaction: { key: { chat: 'status@broadcast', id: 'S1', participant: PEER }, text: '👍' } }))
	assert.equal(reaction.content.reaction.key.chat, 'status@broadcast')
})

// ---- HB-765 addendum 4 ------------------------------------------------------

test('HB-765 add. 4: reactToMessage refuses non-channel targets', async () => {
	const queries = []
	const port = {
		query: async (node) => {
			queries.push(node)
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		},
		onNode: () => () => {},
		sendNode: () => {},
		creds: () => ({ me: { id: SELF } })
	}
	const newsletter = new NewsletterService(port)
	for (const target of [PEER, GROUP, '999@evil.example']) {
		assert.equal(await codeOfAsync(() => newsletter.reactToMessage(target, 'msg-1', '❤️')), 'service/invalid-request', target)
	}
	assert.equal(queries.length, 0, 'no reaction stanza framed')
	await newsletter.reactToMessage(CHANNEL, 'msg-1', '❤️')
	assert.equal(queries.length, 1)
	assert.equal(queries[0].attrs.to, CHANNEL)
})

// ---- HB-1033 addendum 1 -----------------------------------------------------

const replyIq = (node, content = []) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content })
const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) throw err
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}
const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [{ tag: 'pair-device', attrs: {}, content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
})
const qrClient = async () => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const client = createClient({ url: rig.url, certRootPublicKey: rig.rootPublicKey, certRootSerial: 0, qrTimeoutMs: 40, reconnect: { enabled: false } })
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return { rig, client, qrs }
}

test('HB-1033 add. 1: a qr handler switching to code keeps the paused refs for the switch back', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		let switched = false
		client.events.on('qr', () => {
			if (!switched) {
				switched = true
				client.session.switchPairingChannel('code')
			}
		})
		await pushNode(rig, pairDeviceStanza('Q1', ['r1', 'r2', 'r3']))
		await settle(150)
		assert.equal(qrs.length, 1, 'rotation paused in code mode')
		client.session.switchPairingChannel('scan')
		await waitFor(() => qrs.length >= 3, 'paused refs resume after the switch back')
		assert.ok(qrs[1].includes('#r2,'))
		assert.ok(qrs[2].includes('#r3,'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1033 add. 1: a code->scan switch inside the qr handler leaves no orphan timer', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		let switched = false
		client.events.on('qr', () => {
			if (!switched) {
				switched = true
				client.session.switchPairingChannel('code')
				client.session.switchPairingChannel('scan')
			}
		})
		await pushNode(rig, pairDeviceStanza('Q1', ['r1', 'r2', 'r3', 'r4']))
		await waitFor(() => qrs.length >= 2, 'inner chain emitted r2')
		client.session.switchPairingChannel('code')
		await settle(150)
		assert.equal(qrs.length, 2, 'no orphan timer fired in code mode')
		client.session.switchPairingChannel('scan')
		await waitFor(() => qrs.length >= 4, 'remaining refs survive the pause')
		assert.ok(qrs[3].includes('#r4,'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1033 add. 1: a pairingState listener switching back to scan is not paused by the outer switch', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		await pushNode(rig, pairDeviceStanza('Q1', ['r1', 'r2', 'r3']))
		await waitFor(() => qrs.length >= 1, 'chain running')
		let switchedBack = false
		client.events.on('pairingState', (payload) => {
			if (!switchedBack && payload.to === 'awaiting-code') {
				switchedBack = true
				client.session.switchPairingChannel('scan')
			}
		})
		client.session.switchPairingChannel('code')
		assert.equal(client.session.state(), 'awaiting-scan', 'inner switch-back wins')
		await waitFor(() => qrs.length >= 3, 'chain kept rotating after the re-entrant switch')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-1035 addendum 3 -----------------------------------------------------

test('HB-1035 add. 3: core ack binds chat, participant, recipient and type', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) return undefined
			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'digest') return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			if (child === 'count') return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
			return replyIq(node)
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: (() => { const k = generateX25519KeyPair(); return { public: k.publicKey, private: k.privateKey } })(),
			noiseKey: (() => { const k = generateX25519KeyPair(); return { public: k.publicKey, private: k.privateKey } })(),
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await pushNode(rig, { tag: 'message', attrs: { id: 'G1', from: '999@evil.example', participant: CHANNEL, recipient: GROUP, type: 'bogus-type' }, content: [] })
		await pushNode(rig, { tag: 'notification', attrs: { id: 'G2', from: 'abc@g.us', type: 'w:gp2' }, content: [] })
		await pushNode(rig, { tag: 'message', attrs: { id: 'G3', from: PEER, participant: CHANNEL, recipient: GROUP, type: 'bogus-type' }, content: [] })
		await pushNode(rig, { tag: 'message', attrs: { id: 'C1', from: PEER, participant: '628333@s.whatsapp.net', type: 'text' }, content: [] })
		await waitFor(() => rig.receivedNodes.filter((node) => node.tag === 'ack').length >= 2, 'two bound acks')
		await settle(150)
		const acks = rig.receivedNodes.filter((node) => node.tag === 'ack')
		assert.equal(acks.length, 2, 'ghost chats draw no ack')
		const byId = Object.fromEntries(acks.map((ack) => [ack.attrs.id, ack.attrs]))
		assert.deepEqual(byId.G3, { class: 'message', id: 'G3', to: PEER, from: '6212345@s.whatsapp.net' }, 'ghost echoes omitted')
		assert.deepEqual(byId.C1, {
			class: 'message',
			id: 'C1',
			to: PEER,
			participant: '628333@s.whatsapp.net',
			type: 'text',
			from: '6212345@s.whatsapp.net'
		})
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---- HB-1032 addendum 1 -----------------------------------------------------

test('HB-1032 add. 1: primary_hello from a peer spends no companion-finish attempt', async () => {
	const identityPair = genuineB64Pair()
	const noisePair = genuineB64Pair()
	const REF = Buffer.from('ref-test-01', 'utf8')
	const store = new MemoryCredsStore()
	let current = normalizeCredentials({
		identityKey: identityPair,
		noiseKey: noisePair,
		registrationId: 42
	})
	const sent = []
	const manager = new PairingCodeManager({
		port: {
			query: async () => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
			}),
			sendNode: (node) => sent.push(node)
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => { current = creds },
			saveCreds: async (creds) => { await store.save(creds) },
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		now: () => 1_000_000,
		setTimer: () => 1,
		clearTimer: () => {}
	})
	await manager.requestPairingCode('628123456789')
	const hello = (from) => ({
		tag: 'notification',
		attrs: { type: 'link_code_companion_reg', ...(from !== undefined ? { from } : {}) },
		content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'primary_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
	})
	assert.equal(manager.handleLinkCodeNotification(hello(PEER)), false, 'peer hello refused')
	assert.equal(manager.handleLinkCodeNotification(hello(CHANNEL)), false, 'channel hello refused')
	assert.equal(manager.handleLinkCodeNotification(hello(CHANNEL)), false)
	assert.equal(manager.handleLinkCodeNotification(hello(CHANNEL)), false)
	await settle(20)
	assert.equal(sent.length, 0, 'no finish sent for ghost hellos')
	// Control: the server hello still finishes (budget untouched).
	assert.equal(manager.handleLinkCodeNotification(hello('@s.whatsapp.net')), true)
	await settle(20)
	assert.equal(sent.length, 1, 'server hello sent exactly one finish')
	await manager.dispose()
})

// ---- HB-1018 addendum 32 ----------------------------------------------------

test('HB-1018 add. 32: ghost me.id is refused at normalize, snapshot and payload', () => {
	const identityPair = genuineB64Pair()
	const noisePair = genuineB64Pair()
	const raw = (id) => ({
		identityKey: identityPair,
		noiseKey: noisePair,
		registrationId: 42,
		me: { id }
	})
	for (const id of ['abc@g.us', '999@evil.example', 'hello', 'not-a-number@s.whatsapp.net']) {
		assert.equal(codeOf(() => normalizeCredentials(raw(id))), 'session/bad-credentials', id)
	}
	// Batch 3.0.26 amendment (item 61, HB-974 add. 60): the
	// phone-domain identity carries a plain uint16 device
	// part — '628111:3' is companion device 3; the old
	// '628003' device text names device 628003, past the
	// wire range the creds boundary refuses.
	const good = normalizeCredentials(raw('628111:3@s.whatsapp.net'))
	assert.equal(good.me.id, '628111:3@s.whatsapp.net')
	assert.equal(codeOf(() => snapshotCredentials({ ...good, me: { id: 'abc@g.us' } })), 'session/bad-credentials')
	assert.equal(snapshotCredentials(good).me.id, '628111:3@s.whatsapp.net')
	assert.equal(codeOf(() => composeClientPayload({ ...good, me: { id: '999@evil.example' } })), 'session/bad-credentials')
	const payload = composeClientPayload(good)
	assert.equal(payload.username, 628111)
	assert.equal(payload.device, 3)
})

// ---- signal helpers ----------------------------------------------------------

const enc = new TextEncoder()
async function makePair() {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundleB = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundleB.signedPreKey.keyId, publicKey: bundleB.signedPreKey.keyPair.publicKey, signature: bundleB.signedPreKey.signature },
		oneTimePreKey: { keyId: bundleB.preKeys[0].keyId, publicKey: bundleB.preKeys[0].keyPair.publicKey }
	})
	return { a, b, storeA, storeB }
}

// ---- HB-636 addendum 18 -----------------------------------------------------

test('HB-636 add. 18: records without exactly one usable open session are corrupt', async () => {
	const { a, b, storeA, storeB } = await makePair()
	const first = await a.encryptForPeer('222', enc.encode('hello'))
	await b.decryptFromPeer('111', first.kind, first.body)
	// Control: the healthy responder record encrypts and decrypts back.
	const reply = await b.encryptForPeer('111', enc.encode('back'))
	assert.equal(new TextDecoder().decode(await a.decryptFromPeer('222', reply.kind, reply.body)), 'back')

	const mutate = async (fn) => {
		const record = JSON.parse(await storeB.loadSession('111.0'))
		fn(Object.values(record._sessions)[0])
		await storeB.saveSession('111.0', JSON.stringify(record))
	}
	// A-T1: every entry closed. HB-636 addendum 24: the
	// archived all-closed record is legitimate (decrypt
	// speaks for it), so encrypt names it no-session — the
	// rebuild path — not corrupt-session.
	await mutate((entry) => { entry.indexInfo.closed = 1700000000000 })
	await assert.rejects(b.encryptForPeer('111', enc.encode('x')), hasCode('signal/no-session'))
	// A-T2: open entry without a sending chain (receiving only).
	const pair2 = await makePair()
	const hello2 = await pair2.a.encryptForPeer('222', enc.encode('hello'))
	await pair2.b.decryptFromPeer('111', hello2.kind, hello2.body)
	const rec2 = JSON.parse(await pair2.storeB.loadSession('111.0'))
	const entry2 = Object.values(rec2._sessions)[0]
	for (const [key, chain] of Object.entries(entry2._chains)) {
		if (chain.chainType === 1) delete entry2._chains[key]
	}
	// HB-625 addendum 19: the save guard refuses this record
	// at save now, so the load guard is exercised through a
	// store whose load answers the mutated text directly.
	const b2 = new EngineSignalProvider(wrapStore(pair2.storeB, { loadSession: async () => JSON.stringify(rec2) }))
	await assert.rejects(b2.encryptForPeer('111', enc.encode('x')), hasCode('signal/corrupt-session'))
	// A-T3: sending chain key material false.
	const pair3 = await makePair()
	const hello3 = await pair3.a.encryptForPeer('222', enc.encode('hello'))
	await pair3.b.decryptFromPeer('111', hello3.kind, hello3.body)
	const rec3 = JSON.parse(await pair3.storeB.loadSession('111.0'))
	const entry3 = Object.values(rec3._sessions)[0]
	const sending = Object.values(entry3._chains).find((chain) => chain.chainType === 1)
	sending.chainKey.key = false
	const b3 = new EngineSignalProvider(wrapStore(pair3.storeB, { loadSession: async () => JSON.stringify(rec3) }))
	await assert.rejects(b3.encryptForPeer('111', enc.encode('x')), hasCode('signal/corrupt-session'))
	void storeA
})

// ---- HB-913 addendum 4 ------------------------------------------------------

const wrapStore = (base, overrides = {}) => ({
	loadIdentity: () => base.loadIdentity(),
	saveIdentity: (id) => base.saveIdentity(id),
	loadRegistrationId: () => base.loadRegistrationId(),
	saveRegistrationId: (id) => base.saveRegistrationId(id),
	loadPreKey: (id) => base.loadPreKey(id),
	savePreKey: (r) => base.savePreKey(r),
	removePreKey: (id) => base.removePreKey(id),
	preKeyIds: () => base.preKeyIds(),
	loadSignedPreKey: (id) => base.loadSignedPreKey(id),
	saveSignedPreKey: (r) => base.saveSignedPreKey(r),
	signedPreKeyIds: () => base.signedPreKeyIds(),
	loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
	loadSession: (a) => base.loadSession(a),
	saveSession: (a, s) => base.saveSession(a, s),
	removeSession: (a) => base.removeSession(a),
	sessionAddresses: () => base.sessionAddresses(),
	loadPeerIdentity: (i) => base.loadPeerIdentity(i),
	savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
	removePeerIdentity: (i) => base.removePeerIdentity(i),
	peerIdentityIds: () => base.peerIdentityIds(),
	loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
	loadSenderKeyState: (k) => base.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
	...overrides
})
const bundleFor = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

test('HB-913 add. 4: a pin committed mid-sweep is removed by the re-enumeration pass', async () => {
	const base = new InMemorySignalStore()
	let armed = true
	const store = wrapStore(base, {
		peerIdentityIds: async () => {
			const current = await base.peerIdentityIds()
			if (armed) {
				armed = false
				// A peer pin landing after the sweep's enumeration.
				const pin = new Uint8Array(33).fill(9)
				pin[0] = 5
				await base.savePeerIdentity('628333.1', pin)
			}
			return current
		}
	})
	const alice = new EngineSignalProvider(store)
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await alice.processPeerBundle('628222', await bundleFor(bob))
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	await alice.reseedIdentity({ identity: await donor.identityKeyPair(), registrationId: 888 })
	assert.equal(await base.loadPeerIdentity('628333.1'), undefined, 'the mid-sweep pin was swept')
	assert.deepEqual(await base.peerIdentityIds(), [], 'no old-identity pin survives the reseed')
	// Control: the peer's legitimate post-reseed bundle is accepted.
	await alice.processPeerBundle('628222', await bundleFor(bob))
})

// ---- HB-905 addendum 2 ------------------------------------------------------

test('HB-905 add. 2: peerSessionInfo speaks only for exactly one valid open session', async () => {
	const { a, storeA } = await makePair()
	await a.encryptForPeer('222', enc.encode('hello'))
	const control = await a.peerSessionInfo('222')
	assert.ok(control, 'control: the open session speaks')
	const record = JSON.parse(await storeA.loadSession('222.0'))
	const [realKey, realEntry] = Object.entries(record._sessions)[0]
	assert.equal(control.baseKey, realKey)
	// C-T1: a second open clone with higher used + reg 9999.
	const cloneKeyBytes = new Uint8Array(33).fill(11)
	cloneKeyBytes[0] = 5
	const cloneKey = Buffer.from(cloneKeyBytes).toString('base64')
	const clone = JSON.parse(JSON.stringify(realEntry))
	clone.registrationId = 9999
	clone.indexInfo.used = 9999999999999
	record._sessions[cloneKey] = clone
	// HB-625 addendum 19: the save guard refuses these
	// records at save, so peerSessionInfo's load-side verdict
	// is exercised through a store answering the mutated
	// text directly.
	const a2 = new EngineSignalProvider(wrapStore(storeA, { loadSession: async () => JSON.stringify(record) }))
	assert.equal(await a2.peerSessionInfo('222'), undefined, 'two open entries: unknown')
	// C-T2: open entry loses its registrationId; a closed clone carries reg 9999.
	delete record._sessions[cloneKey]
	delete realEntry.registrationId
	clone.indexInfo.closed = 1700000000000
	record._sessions[cloneKey] = clone
	assert.equal(await a2.peerSessionInfo('222'), undefined, 'malformed open + closed clone: unknown')
})

// ---- HB-1018 addendum 33 ----------------------------------------------------

test('HB-1018 add. 33: ghost groupId domains and reusePeerId are refused', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await provider.createGroupSession(GROUP)
	for (const ghost of [CHANNEL, PEER, 'status@broadcast']) {
		await assert.rejects(provider.processGroupDistribution(ghost, '628222', distributionMessage), hasCode('signal/invalid-group-id'), ghost)
		await assert.rejects(provider.createGroupSession(ghost), hasCode('signal/invalid-group-id'), ghost)
	}
	await assert.rejects(
		provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: CHANNEL }),
		hasCode('signal/invalid-argument')
	)
	// Controls: a real group id and a bare opaque host id both work;
	// a real peer id re-offers its one-time key.
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	await receiver.processGroupDistribution(GROUP, '628222', distributionMessage)
	const bare = await provider.createGroupSession('g1')
	assert.ok(bare.distributionMessage.length > 0, 'bare opaque host id stays usable')
	const first = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628333' })
	const second = await provider.ownPreKeyBundle({ oneTimeCount: 1, reuseUnconsumedOneTimeKey: true, reusePeerId: '628333' })
	assert.equal(second.preKeys[0].keyId, first.preKeys[0].keyId, 'control reuse re-offers the same key')
})

// ---- HB-657 addendum 5 ------------------------------------------------------

test('HB-657 add. 5: pending-invite fields bind to their domains and recorded states', () => {
	const parsed = parseNewsletterPendingInvites([
		{ jid: '123456@g.us', userId: '999888@newsletter', state: 'bogus-state' },
		{},
		{ jid: 'status@broadcast', userId: ' ', state: ' ' },
		{ jid: '120363222', user_id: PEER, state: 'pending' }
	])
	assert.deepEqual(parsed, [{ jid: '120363222@newsletter', userId: PEER, state: 'pending' }])
	const control = parseNewsletterPendingInvites([{ newsletter_id: CHANNEL, user_id: PEER, state: 'pending' }])
	assert.deepEqual(control, [{ jid: CHANNEL, userId: PEER, state: 'pending' }])
})

// ---- HB-888 addendum 3 ------------------------------------------------------

test('HB-888 add. 3: metadata id must be a channel and role/mute bind to recorded values', () => {
	assert.equal(codeOf(() => parseNewsletterMetadata({ id: '123456@g.us', viewer_metadata: { role: 'OWNER', mute: 'OFF' } })), 'service/invalid-response')
	assert.equal(codeOf(() => parseNewsletterMetadata({ id: ' ' })), 'service/invalid-response')
	const ghost = parseNewsletterMetadata({ id: CHANNEL, viewer_metadata: { role: 'owner-forever', mute: 'sometimes' } })
	assert.equal(ghost.viewerRole, undefined)
	assert.equal(ghost.muteState, undefined)
	const bare = parseNewsletterMetadata({ id: '120363222', viewer_metadata: { role: 'ADMIN', mute: 'OFF' } })
	assert.equal(bare.id, '120363222@newsletter', 'bare digit id normalises to the channel JID')
	assert.equal(bare.viewerRole, 'ADMIN')
	assert.equal(bare.muteState, 'OFF')
	const control = parseNewsletterMetadata({ id: CHANNEL, name: 'Chan', viewer_metadata: { role: 'OWNER', mute: 'ON' } })
	assert.equal(control.id, CHANNEL)
	assert.equal(control.viewerRole, 'OWNER')
})

// ---- HB-1004 addendum 87 ----------------------------------------------------

test('HB-1004 add. 87: encryptMsmsgBotMessage snapshots iv/targetJid exactly once', () => {
	const secret = new Uint8Array(32).fill(7)
	const plaintext = buildMessageProto({ text: 'bot reply' })
	const ivA = new Uint8Array(12).fill(1)
	const ivB = new Uint8Array(12).fill(2)
	let ivReads = 0
	const flipping = {
		plaintext,
		secret,
		messageId: 'M1',
		targetJid: SELF,
		get iv() {
			ivReads += 1
			return ivReads <= 2 ? ivA : ivB
		}
	}
	const framed = encryptMsmsgBotMessage(flipping)
	assert.equal(ivReads, 1, 'iv read exactly once')
	const roundTrip = decryptMsmsgBotMessage({ encrypted: framed, secret, messageIdCandidates: ['M1'], targetJidCandidates: [SELF] })
	assert.deepEqual([...roundTrip.plaintext], [...plaintext], 'own output decrypts')
	let targetReads = 0
	const flippingTarget = {
		plaintext,
		secret,
		iv: ivA,
		messageId: 'M1',
		get targetJid() {
			targetReads += 1
			return targetReads <= 1 ? SELF : 42
		}
	}
	const framed2 = encryptMsmsgBotMessage(flippingTarget)
	assert.equal(targetReads, 1, 'targetJid read exactly once')
	assert.ok(decryptMsmsgBotMessage({ encrypted: framed2, secret, messageIdCandidates: ['M1'], targetJidCandidates: [SELF] }).plaintext.length > 0)
	assert.equal(
		codeOf(() => encryptMsmsgBotMessage({ plaintext, secret, iv: ivA, targetJid: 42 })),
		'meta-ai/invalid-target-jid',
		'non-string targetJid is a structured refusal, never a raw throw'
	)
	// Control round-trip.
	const control = encryptMsmsgBotMessage({ plaintext, secret, iv: ivA, messageId: 'M1', targetJid: SELF })
	assert.deepEqual([...decryptMsmsgBotMessage({ encrypted: control, secret, messageIdCandidates: ['M1'], targetJidCandidates: [SELF] }).plaintext], [...plaintext])
})

// ---- HB-1007 addendum 7 -----------------------------------------------------

test('HB-1007 add. 7: postStatus requires metadata belonging to the target channel', async () => {
	const sent = []
	const port = {
		sendNode: (node) => { sent.push(node) }, // fix2017: void ack; push() number is a refused primitive ack
		onNode: () => () => {},
		creds: () => ({ me: { id: SELF } })
	}
	const other = new ChannelStatusService(port, async () => ({ id: '120363999@newsletter', name: 'Other', viewerRole: 'OWNER' }))
	assert.equal(await codeOfAsync(() => other.postStatus({ jid: CHANNEL, content: { text: 'x' } })), 'newsletter-status/metadata-mismatch')
	const ghost = new ChannelStatusService(port, async () => ({ id: '123456@g.us', name: 'Ghost', viewerRole: 'OWNER' }))
	assert.equal(await codeOfAsync(() => ghost.postStatus({ jid: CHANNEL, content: { text: 'x' } })), 'newsletter-status/metadata-mismatch')
	assert.equal(sent.length, 0, 'nothing posted under foreign metadata')
	const owner = new ChannelStatusService(port, async () => ({ id: CHANNEL, name: 'Chan', viewerRole: 'OWNER' }))
	const result = await owner.postStatus({ jid: CHANNEL, content: { text: 'x' } })
	assert.equal(result.jid, CHANNEL)
	assert.equal(sent.length, 1)
	const guest = new ChannelStatusService(port, async () => ({ id: CHANNEL, name: 'Chan', viewerRole: 'GUEST' }))
	assert.equal(await codeOfAsync(() => guest.postStatus({ jid: CHANNEL, content: { text: 'x' } })), 'newsletter-status/not-admin')
	assert.equal(sent.length, 1, 'guest posted nothing')
})
