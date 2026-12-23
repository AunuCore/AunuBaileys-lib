// fix320-g7.test.mjs — batch 3.0.20 group G7 regression tests:
// HB-982 addenda 59-70 (collection caps counted raw entries
// before validation/dedupe, so valid unique tails were lost or
// refused). Every trial mirrors the heartbeat probe scenario:
// cap-many junk or duplicate entries first, one valid distinct
// entry behind them. Addenda 64/67/69 were already closed by
// earlier cap-counts-unique fixes (add. 38/42); their trials
// assert the closed behaviour as evidence. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { reconcileMentions } from '../dist/esm/services/content.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MediaService } from '../dist/esm/services/media.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import {
	NewsletterService,
	parseNewsletterInsights,
	parseNewsletterPendingInvites,
	parseNewsletterSubscribedList
} from '../dist/esm/services/newsletter.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { validateBroadcastJidList } from '../dist/esm/services/relay-extras.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { buildMusicAllowlist } from '../dist/esm/services/status-stickers.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { buildStickerExifPayload } from '../dist/esm/services/sticker-exif.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))
const PEER = '628222@s.whatsapp.net'
const SELF = '628111@s.whatsapp.net'
const GROUP = '120363000@g.us'
const USER = '6281234567890@s.whatsapp.net'
const CHANNEL = '120363@newsletter'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iq = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder
		this.handler = null
		this.me = { id: SELF, name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder ? this.responder(queriedNode, this.queries.length) : iq([])
	}

	onNode(tag, fn) {
		this.handler = fn
		return () => {
			this.handler = null
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me }
	}
}

const mexByQueryId = (payloadByQueryId) => (queryNode) => {
	const queryId = queryNode.content[0].attrs.query_id
	const payload = payloadByQueryId[queryId]
	if (payload instanceof Error) {
		throw payload
	}

	return iq([node('result', {}, JSON.stringify({ data: payload ?? {} }))])
}
const variablesOf = (port, index = 0) => JSON.parse(new TextDecoder().decode(port.queries[index].content[0].content)).variables
const groupNode = (id, subject = 'S', participants = []) =>
	node('group', { id, subject }, participants.map((p) => node('participant', p)))
const outcomePort = () =>
	new FakePort((queried) => {
		const batch = queried.content[0].content
		const action = queried.content[0].tag
		return iq([node(action, {}, batch.map((p) => node('participant', { jid: p.attrs.jid })))])
	})

const makeMessagesService = (options = {}) => {
	const bus = new TypedBus()
	const events = { receipts: [], media: [] }
	bus.on('message-receipt.update', (p) => events.receipts.push(p))
	bus.on('messages.media-update', (p) => events.media.push(p))
	const handlers = new Map()
	const sent = []
	const bundles = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async (peer, bundle) => bundles.push(bundle),
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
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
		sendNode: (sentNode) => {
			sent.push(sentNode)
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, bus, {
		sleep: async () => {},
		now: () => 1700000000000,
		...(options.store ? { store: options.store } : {})
	})
	svc.start()
	const inject = (injected) => {
		for (const handler of [...(handlers.get(injected.tag) ?? [])]) handler(injected)
	}
	return { svc, events, inject, sent, bundles }
}

const seededStore = () => {
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'M1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 })
	return store
}

// Minimal VP8L WebP the sticker builders can size (fix319 pattern).
const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = new Uint8Array(8 + data.length + (data.length % 2))
	chunk.set([0x56, 0x50, 0x38, 0x4c], 0)
	new DataView(chunk.buffer).setUint32(4, data.length, true)
	chunk.set(data, 8)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}
// HB-957 addendum 2: the descriptor answers the SHA-256 of
// the bytes the port received.
// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const uploadDescriptor = (bytes, mediaType = 'sticker') => ({
	url: 'https://mmg.whatsapp.net/v/x',
	directPath: '/v/x',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(3), mediaType, bytes),
	mediaKey: new Uint8Array(32).fill(3)
})

// ---- HB-982 add. 59: recv/retry caps count validated deduplicated entries ----

test('HB-982 add. 59: a valid receipt tail behind 1024 junk participants is announced', async () => {
	const h = makeMessagesService()
	try {
		const junk = Array.from({ length: 1024 }, () => ({ tag: 'participant', attrs: {}, content: [] }))
		const valid = { tag: 'participant', attrs: { key: PEER, message_id: 'M9' }, content: [] }
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, type: 'read' },
			content: [{ tag: 'participants', attrs: {}, content: [...junk, valid] }]
		})
		await settle()
		assert.equal(h.events.receipts.length, 1)
		assert.deepEqual(
			h.events.receipts[0].receipts.map((r) => r.messageId),
			['M9']
		)
	} finally {
		h.svc.dispose()
	}
})

test('HB-982 add. 59: duplicate participants collapse and the distinct tail survives', async () => {
	const h = makeMessagesService()
	try {
		const dup = Array.from({ length: 1024 }, () => ({
			tag: 'participant',
			attrs: { key: PEER, message_id: 'M1' },
			content: []
		}))
		const valid = { tag: 'participant', attrs: { key: PEER, message_id: 'M9' }, content: [] }
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, type: 'read' },
			content: [{ tag: 'participants', attrs: {}, content: [...dup, valid] }]
		})
		await settle()
		assert.equal(h.events.receipts.length, 1)
		assert.deepEqual(
			h.events.receipts[0].receipts.map((r) => r.messageId),
			['M1', 'M9']
		)
	} finally {
		h.svc.dispose()
	}
})

test('HB-982 add. 59: a valid rmr attribute behind 1024 invalid ones is copied', async () => {
	const h = makeMessagesService()
	try {
		const attrs = {}
		for (let i = 0; i < 1024; i++) attrs[`k${i}`] = 'a b'
		attrs.reason = 'gone'
		h.inject({
			tag: 'receipt',
			attrs: { from: PEER, id: 'MR1', type: 'mediaretry' },
			content: [{ tag: 'rmr', attrs, content: [] }]
		})
		await settle()
		assert.equal(h.events.media.length, 1)
		assert.equal(h.events.media[0].updates[0].reason, 'gone')
	} finally {
		h.svc.dispose()
	}
})

test('HB-982 add. 59: a retry bundle behind 64 junk children is injected', async () => {
	const h = makeMessagesService({ store: seededStore() })
	try {
		const junkKids = Array.from({ length: 64 }, () => ({ tag: 'junk', attrs: {}, content: [] }))
		const bundleChildren = [
			{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 0, 42]) },
			{
				tag: 'keys',
				attrs: {},
				content: [
					{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
					{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(1) },
					{
						tag: 'skey',
						attrs: {},
						content: [
							{ tag: 'id', attrs: {}, content: new Uint8Array([7]) },
							{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(2) },
							{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(3) }
						]
					}
				]
			}
		]
		h.inject({ tag: 'receipt', attrs: { from: PEER, id: 'M1', type: 'retry' }, content: [...junkKids, ...bundleChildren] })
		await settle()
		assert.equal(h.bundles.length, 1)
		assert.equal(h.bundles[0].registrationId, 42)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 add. 60: send-side list caps count unique validated entries ------

test('HB-982 add. 60: a broadcast list of duplicates plus one distinct JID validates', () => {
	const jids = validateBroadcastJidList([...Array(256).fill('628111@broadcast'), '628222@broadcast'])
	assert.deepEqual(jids, ['628111@broadcast', '628222@broadcast'])
	assert.throws(
		() => validateBroadcastJidList(Array.from({ length: 257 }, (_, i) => `${1000 + i}@broadcast`)),
		hasCode('service/broadcast-invalid-list')
	)
})

test('HB-982 add. 60: groupMembers of 257 copies of one member sends', async () => {
	// HB-970 addendum 2 (batch 3.0.23): the groupMembers cap
	// aligned with the 1024 roster ceiling, so the copy and
	// distinct counts move to cap+1 to keep proving the cap
	// counts unique validated members, not raw entries.
	const h = makeMessagesService()
	try {
		await h.svc.send(GROUP, { text: 'x' }, { groupMembers: Array(1025).fill(PEER) })
		assert.ok(h.sent.length > 0)
		await assert.rejects(
			() => h.svc.send(GROUP, { text: 'x' }, { groupMembers: Array.from({ length: 1025 }, (_, i) => `628${100000 + i}@s.whatsapp.net`) }),
			hasCode('messages/invalid-input')
		)
	} finally {
		h.svc.dispose()
	}
})

test('HB-982 add. 60: 257 copies of one mention reconcile as one mention', () => {
	const result = reconcileMentions({ extendedText: { text: 'hi', mentions: Array(257).fill(PEER) } }, new IdentityMap())
	assert.deepEqual(result.extendedText.mentions, [PEER])
	assert.throws(
		() =>
			reconcileMentions(
				{ extendedText: { text: 'hi', mentions: Array.from({ length: 257 }, (_, i) => `628${100000 + i}@s.whatsapp.net`) } },
				new IdentityMap()
			),
		hasCode('content/invalid-mentions')
	)
})

// ---- HB-982 add. 61: antiBan.codes cap counts unique codes -------------------

test('HB-982 add. 61: 33 copies of one anti-ban code are accepted, 33 distinct refused', async () => {
	const socket = {
		on: () => () => {},
		connect: async () => {},
		end: async () => {}
	}
	const manager = createReconnectManager({
		connect: () => socket,
		antiBan: { codes: Array(33).fill(503) },
		sleep: async () => {}
	})
	await manager.dispose()
	assert.throws(
		() =>
			createReconnectManager({
				connect: () => socket,
				antiBan: { codes: Array.from({ length: 33 }, (_, i) => 500 + i) },
				sleep: async () => {}
			}),
		hasCode('runtime/reconnect-invalid-options')
	)
})

// ---- HB-982 add. 62: focus-4 caller list caps count unique entries ----------

test('HB-982 add. 62: a newsletter batch of 101 copies of one channel runs once', async () => {
	const port = new FakePort(
		mexByQueryId({ '6563316087068696': { xwa2_newsletter_join_v2: { id: CHANNEL } } })
	)
	// The follow action resolves through its own recorded query id;
	// answer every Mex query with a join-shaped payload instead.
	port.responder = (queryNode) => {
		const payload = { xwa2_newsletter_join_v2: { id: CHANNEL } }
		void queryNode
		return iq([node('result', {}, JSON.stringify({ data: payload }))])
	}
	const newsletter = new NewsletterService(port)
	const outcomes = await newsletter.newsletterBatchAction('follow', Array(101).fill(CHANNEL), { sleep: async () => {} })
	assert.equal(outcomes.length, 1)
	assert.equal(outcomes[0].ok, true)
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', Array.from({ length: 101 }, (_, i) => `${1000 + i}@newsletter`), { sleep: async () => {} }),
		hasCode('service/invalid-request')
	)
})

test('HB-982 add. 62: createGroup with 1025 copies of one participant creates once', async () => {
	const port = new FakePort(() => iq([groupNode('999@g.us')]))
	const groups = new GroupsService(port)
	await groups.createGroup('S', Array(1025).fill(USER))
	assert.equal(port.queries.length, 1)
	assert.deepEqual(
		port.queries[0].content[0].content.map((p) => p.attrs.jid),
		[USER]
	)
	await assert.rejects(
		() => groups.createGroup('S', Array.from({ length: 1025 }, (_, i) => `${1000 + i}@s.whatsapp.net`)),
		hasCode('service/invalid-request')
	)
})

test('HB-982 add. 62: communityParticipantsUpdate with 1025 copies of one participant applies once', async () => {
	const port = outcomePort()
	const communities = new CommunitiesService(port)
	const outcomes = await communities.communityParticipantsUpdate(GROUP, Array(1025).fill(USER), 'add')
	assert.equal(outcomes.length, 1)
	assert.equal(outcomes[0].jid, USER)
	assert.equal(port.queries[0].content[0].content.length, 1)
})

test('HB-982 add. 62: fetchInsights with 257 copies of one metric queries once', async () => {
	const port = new FakePort(
		mexByQueryId({ '6563316087068696': { xwa2_newsletter_insights: [{ metric_id: '7', value: 42 }] } })
	)
	const newsletter = new NewsletterService(port)
	const insights = await newsletter.fetchInsights(CHANNEL, Array(257).fill(7))
	assert.deepEqual(variablesOf(port), { newsletter_id: CHANNEL, metric_ids: ['7'] })
	assert.deepEqual(insights, [{ metric: '7', value: 42 }])
	await assert.rejects(
		() => newsletter.fetchInsights(CHANNEL, Array.from({ length: 257 }, (_, i) => i)),
		hasCode('service/invalid-request')
	)
})

test('HB-982 add. 62: a vote with 65 copies of one option casts once', async () => {
	let seen
	const receipt = await new NewsletterVotePoll(async (v) => {
		seen = v.options
		return { acknowledged: true }
	}).vote(CHANNEL, { serverId: 'm1', options: Array(65).fill('Yes') })
	assert.deepEqual(seen, ['Yes'])
	assert.deepEqual(receipt.options, ['Yes'])
	await assert.rejects(
		() =>
			new NewsletterVotePoll(async () => ({ acknowledged: true })).vote(CHANNEL, {
				serverId: 'm1',
				options: Array.from({ length: 65 }, (_, i) => `opt${i}`)
			}),
		hasCode('runtime/newsletter-vote-invalid-input')
	)
})

// ---- HB-982 add. 63: media caller list caps count unique entries ------------

test('HB-982 add. 63: a sticker with 257 copies of one mention builds with one', async () => {
	let uploads = 0
	const built = await buildSticker(
		async (bytes) => {
			uploads++
			return uploadDescriptor(bytes)
		},
		vp8lWebP(64, 64),
		{ mentions: Array(257).fill(PEER) }
	)
	assert.equal(uploads, 1)
	assert.deepEqual(built.sticker.mentions, [PEER])
})

// HB-1041 addendum 2 fixture amendment: sound-sticker
// audio is a complete Ogg/Opus stream, probed before it
// is stamped — zero bytes no longer build.
const OGG_CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}

		table[i] = r >>> 0
	}

	return table
})()
const oggCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	return crc >>> 0
}
const oggPage = (headerType, granule, seq, packet) => {
	const page = new Uint8Array(28 + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, 42, true)
	view.setUint32(18, seq, true)
	page[26] = 1
	page[27] = packet.length
	page.set(packet, 28)
	view.setUint32(22, oggCrc(page), true)
	return page
}
const oggStream = () => {
	const head = new Uint8Array(19)
	head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
	head[8] = 1
	head[9] = 1
	head[10] = 0x38
	head[11] = 0x01
	new DataView(head.buffer).setUint32(12, 48000, true)
	const tags = new Uint8Array(16)
	tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0)
	const pages = [oggPage(0x02, 0, 0, head), oggPage(0x00, 0, 1, tags), oggPage(0x00, 1272, 2, new Uint8Array([8, 1, 2, 3])), oggPage(0x04, 2232, 3, new Uint8Array([8, 2, 3, 4]))]
	const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of pages) {
		out.set(p, at)
		at += p.length
	}

	return out
}

test('HB-982 add. 63: a sound sticker with 257 copies of one mention builds with one', async () => {
	const built = await buildSoundSticker(async (bytes, mediaType) => uploadDescriptor(bytes, mediaType), vp8lWebP(64, 64), oggStream(), {
		mentions: Array(257).fill(PEER)
	})
	assert.deepEqual(built.content.stickerAudio.mentions, [PEER])
})

test('HB-982 add. 63: a music allowlist of 65 copies of one host holds one', () => {
	assert.deepEqual(buildMusicAllowlist(Array(65).fill('example.com')), ['example.com'])
	assert.throws(
		() => buildMusicAllowlist(Array.from({ length: 65 }, (_, i) => `h${i}.example.com`)),
		hasCode('content/music-invalid-allowlist')
	)
})

test('HB-982 add. 63: sticker EXIF with 65 copies of one emoji carries one', () => {
	const payload = buildStickerExifPayload({ emojis: Array(65).fill('\u{1F600}') })
	assert.deepEqual(JSON.parse(new TextDecoder().decode(payload.subarray(26))).emojis, ['\u{1F600}'])
})

test('HB-982 add. 63: a placeholder batch of 3001 copies of one message remembers one', () => {
	const voMessage = () => ({
		id: 'm1',
		chatId: PEER,
		from: PEER,
		fromMe: false,
		timestamp: 1,
		viewOnce: 'v2',
		content: { image: { mediaKey: new Uint8Array(32).fill(3), url: 'https://mmg.whatsapp.net/v/x', caption: 'cap' } }
	})
	const dl = new ViewOnceDownloader(async () => new Uint8Array([9]))
	assert.equal(dl.onPlaceholderResend(Array.from({ length: 3001 }, voMessage)), 1)
	assert.equal(dl.recentMessages.size, 1)
})

// ---- HB-982 add. 64: retired sender-key ids (closed by add. 38) -------------

test('HB-982 add. 64: 65 copies of one retired sender-key id save as one in both stores', async () => {
	const store = new InMemorySignalStore()
	await store.saveRetiredSenderKeyIds('state1', Array(65).fill(7))
	assert.deepEqual(await store.loadRetiredSenderKeyIds('state1'), [7])
	await assert.rejects(
		() => store.saveRetiredSenderKeyIds('state1', Array.from({ length: 65 }, (_, i) => i + 1)),
		(err) => err.code === 'signal/invalid-record'
	)

	const backend = new MemoryAuthKeyValueStore()
	const adapter = makeAuthStateFromStore(backend)
	await adapter.signalStore.saveRetiredSenderKeyIds('state1', Array(65).fill(7))
	assert.deepEqual(await adapter.signalStore.loadRetiredSenderKeyIds('state1'), [7])
})

// ---- HB-982 add. 65: readMessages cap counts unique ids ---------------------

test('HB-982 add. 65: readMessages with 1025 copies of one id sends one receipt', () => {
	const h = makeMessagesService({ store: seededStore() })
	try {
		assert.equal(h.svc.readMessages(PEER, Array(1025).fill('M1')), 1)
		assert.equal(h.sent.length, 1)
		assert.equal(h.svc.readMessages(PEER, ['M1', 'M1', 'M1']), 1)
		assert.equal(h.sent.length, 2)
		assert.throws(
			() => h.svc.readMessages(PEER, Array.from({ length: 1025 }, (_, i) => `M${i}`)),
			hasCode('messages/invalid-input')
		)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 add. 66: batch lists carry a total per-call cap -----------------

test('HB-982 add. 66: favorites past the total cap refuse before any patch', async () => {
	const patches = []
	const chats = new ChatsService(new FakePort(), undefined, {
		applyPatch: async (spec) => { patches.push(spec) } // fix1994: void ack; push() number is a refused primitive ack
	})
	await assert.rejects(
		() => chats.addToFavorites(Array.from({ length: 4097 }, (_, i) => `628${100000 + i}@s.whatsapp.net`)),
		hasCode('service/invalid-request')
	)
	assert.equal(patches.length, 0)
	await chats.addToFavorites(Array.from({ length: 4096 }, (_, i) => `628${100000 + i}@s.whatsapp.net`))
	assert.equal(patches.length, 16)
})

test('HB-982 add. 66: participantsUpdate past the total cap refuses before any query', async () => {
	const port = outcomePort()
	const groups = new GroupsService(port)
	await assert.rejects(
		() => groups.participantsUpdate(GROUP, Array.from({ length: 16385 }, (_, i) => `${1000 + i}@s.whatsapp.net`), 'add'),
		hasCode('service/invalid-request')
	)
	assert.equal(port.queries.length, 0)
	const outcomes = await groups.participantsUpdate(
		GROUP,
		Array.from({ length: 1025 }, (_, i) => `${1000 + i}@s.whatsapp.net`),
		'add'
	)
	assert.equal(port.queries.length, 2)
	assert.equal(outcomes.length, 1025)
})

// ---- HB-982 add. 67: pre-key id enumeration cap (closed by add. 38) ---------

test('HB-982 add. 67: a pre-key enumeration of 10001 copies of one id still mints', async () => {
	const store = new InMemorySignalStore()
	store.preKeyIds = async () => Array(10001).fill(5)
	const provider = new EngineSignalProvider(store)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.preKeys.length, 1)
	assert.ok(bundle.preKeys[0].keyId > 5)
})

// ---- HB-982 add. 68: enumeration caps count filtered deduplicated entries ---

test('HB-982 add. 68: a distinct insight behind 256 copies of one metric survives', () => {
	const insights = parseNewsletterInsights([
		...Array.from({ length: 256 }, () => ({ metric: 'a', value: 1 })),
		{ metric: 'b', value: 2 }
	])
	assert.deepEqual(insights, [
		{ metric: 'a', value: 1 },
		{ metric: 'b', value: 2 }
	])
})

test('HB-982 add. 68: a bound invite behind 1024 unbound entries survives', () => {
	const invites = parseNewsletterPendingInvites([
		...Array.from({ length: 1024 }, () => ({})),
		{ jid: CHANNEL }
	])
	assert.deepEqual(invites, [{ jid: CHANNEL }])
})

test('HB-982 add. 68: a distinct subscribed channel behind 1024 copies survives', () => {
	const subscribed = parseNewsletterSubscribedList([
		...Array.from({ length: 1024 }, () => ({ id: CHANNEL })),
		{ id: '120364@newsletter' }
	])
	assert.deepEqual(
		subscribed.map((entry) => entry.id),
		[CHANNEL, '120364@newsletter']
	)
})

test('HB-982 add. 68: a valid message ref behind 1024 empty refs survives', async () => {
	const messages = [
		...Array.from({ length: 1024 }, () => node('message', {})),
		node('message', { server_id: 'S9', id: 'M9' })
	]
	const port = new FakePort(() => iq([node('message_updates', {}, messages)]))
	const refs = await new NewsletterService(port).fetchMessages(CHANNEL, 10)
	assert.deepEqual(refs, [{ serverId: 'S9', id: 'M9' }])
})

test('HB-982 add. 68: a valid blocklist jid behind 4096 blank items survives', async () => {
	const items = [
		...Array.from({ length: 4096 }, () => node('item', {})),
		node('item', { jid: USER })
	]
	const blocklist = await new ContactsService(new FakePort(() => iq([node('list', {}, items)]))).fetchBlocklist()
	assert.deepEqual(blocklist, [USER])
})

test('HB-982 add. 68: a requested usync verdict behind 1024 unrequested users survives', async () => {
	const users = [
		...Array.from({ length: 1024 }, (_, i) =>
			node('user', { jid: `${2000 + i}@s.whatsapp.net` }, [node('contact', { type: 'in' }, `+${2000 + i}`)])
		),
		node('user', { jid: USER }, [node('contact', { type: 'in' }, '+6281234567890')])
	]
	const contacts = new ContactsService(new FakePort(() => iq([node('usync', {}, [node('list', {}, users)])])))
	assert.deepEqual(await contacts.onWhatsApp(['6281234567890']), [{ jid: USER, exists: true }])
})

test('HB-982 add. 68: a requested community outcome behind 1024 unrequested entries survives', async () => {
	const entries = [
		...Array.from({ length: 1024 }, (_, i) => node('participant', { jid: `${2000 + i}@s.whatsapp.net` })),
		node('participant', { jid: USER })
	]
	const communities = new CommunitiesService(new FakePort(() => iq([node('add', {}, entries)])))
	const outcomes = await communities.communityParticipantsUpdate(GROUP, [USER], 'add')
	assert.deepEqual(outcomes, [{ jid: USER, status: '200' }])
})

test('HB-982 add. 68: a valid approval request behind 1024 empty entries survives', async () => {
	const entries = [
		...Array.from({ length: 1024 }, () => node('membership_approval_request', {})),
		node('membership_approval_request', { jid: USER, t: '1' })
	]
	const requests = await new CommunitiesService(
		new FakePort(() => iq([node('membership_approval_requests', {}, entries)]))
	).communityRequestParticipantsList(GROUP)
	assert.deepEqual(requests, [{ jid: USER, t: '1' }])
})

// ---- HB-982 add. 69: media_conn host cap (closed by add. 42) ----------------

test('HB-982 add. 69: a valid media host behind 64 invalid hostnames survives', async () => {
	const hostnames = [...Array.from({ length: 64 }, (_, i) => `bad host ${i}!`), 'mmg.example.test']
	const conn = iq([node('media_conn', { auth: 'abc', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname }, [])))])
	const info = await new MediaService(new FakePort(() => conn)).refreshMediaConn(true)
	assert.deepEqual(
		info.hosts.map((h) => h.hostname),
		['mmg.example.test']
	)
})

// ---- HB-982 add. 70: enforceCap counts only valid collection keys -----------

test('HB-982 add. 70: foreign pre-key keys neither count toward the cap nor evict valid keys', async () => {
	const backend = new MemoryAuthKeyValueStore()
	for (let id = 100; id < 100 + 9995; id++) {
		await backend.set(`default:pre-key:${id}`, 'seeded')
	}

	for (let i = 1; i <= 5; i++) {
		await backend.set(`default:pre-key:foreign${i}`, 'foreign')
	}

	const minting = new EngineSignalProvider(new InMemorySignalStore())
	const [record] = await minting.generatePreKeys(20000, 1)
	const adapter = makeAuthStateFromStore(backend)
	await adapter.signalStore.savePreKey(record)
	assert.equal(await backend.get('default:pre-key:100'), 'seeded')
	assert.equal(await backend.get('default:pre-key:foreign1'), 'foreign')
	assert.equal(adapter.evictionCounts().preKey, 0)
})
