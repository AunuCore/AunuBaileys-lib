// Fix batch 3.0.5 — wave-2 FEATURE deltas from the farm ledger.
// Every test name carries its D-number. Fully offline, fake ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createBugLogs, MAX_BUG_LOG_ENTRIES } from '../dist/esm/diagnostics/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MediaService } from '../dist/esm/services/media.js'
import { MessagesService, buildBizCompanionNode } from '../dist/esm/services/messages.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	NATIVE_FLOW_BUTTON_NAMES,
	WEB_SUPPORTED_INTERACTIVE_FLOWS,
	checkNativeFlowButtons
} from '../dist/esm/services/native-flow.js'
import { NewsletterService, parseNewsletterSubscribedList } from '../dist/esm/services/newsletter.js'
import {
	buildChannelStatusPublishNode,
	makeNewsletterStatusSender,
	parseChannelStatusNode
} from '../dist/esm/services/newsletter-status.js'
import { buildQuizPollSendPlan } from '../dist/esm/services/quiz-poll.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.identity = new IdentityMap()
		// HB-789 addendum 2: the service constructor requires the
		// send-side signal surface to exist; these tests never call it.
		this.signal = {
			encryptForPeer: async () => {
				throw new Error('signal is not used by these tests')
			},
			encryptForGroup: async () => {
				throw new Error('signal is not used by these tests')
			},
			createGroupSession: async () => {
				throw new Error('signal is not used by these tests')
			},
			processPeerBundle: async () => {
				throw new Error('signal is not used by these tests')
			},
			// Receive-side surface: required at construction since
			// HB-789 addendum 3 / HB-778 addendum 1 (batch C2).
			decryptFromPeer: async () => {
				throw new Error('signal is not used by these tests')
			},
			decryptFromGroup: async () => {
				throw new Error('signal is not used by these tests')
			},
			processGroupDistribution: async () => {},
			resetPeer: async () => {},
			ownPreKeyBundle: async () => {
				throw new Error('signal is not used by these tests')
			},
			identityKeyPair: async () => {
				throw new Error('signal is not used by these tests')
			},
			registrationId: async () => 4242
		}
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	inject(incoming) {
		for (const handler of [...(this.handlers.get(incoming.tag) ?? [])]) {
			handler(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}
}

const groupResponse = (id = '12345@g.us') =>
	iqResult([
		node('group', { id, subject: 'Test Group', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '2' }, [
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
			node('participant', { jid: '628222@s.whatsapp.net' })
		])
	])

// ---- D-1698-B / D-1704-J: chat theme -------------------------------------------

test('D-1698-B: chatTheme content round-trips through the one shared builder (generate/relay parity)', () => {
	const content = {
		chatTheme: {
			settingTimestampMs: 1700000000000,
			colorSchemeId: 'scheme-1',
			wallpaper: { kind: 'solidColor', backgroundLightArgb: 0xff112233, backgroundDarkArgb: 0xff445566, isDoodleEnabled: true }
		}
	}
	const bytes = buildMessageProto(content)
	assert.deepEqual(parseMessageProto(bytes).content, content)
	// Relay re-encodes from the parse through the same builder: byte-identical.
	assert.deepEqual(buildMessageProto(parseMessageProto(bytes).content), bytes)
})

test('D-1698-B: ChatsService.buildDirectChatThemeContent validates and the legacy theme methods stay unsupported', async () => {
	const chats = new ChatsService(new FakePort())
	const content = chats.buildDirectChatThemeContent({ wallpaper: { kind: 'default', isDoodleEnabled: true } })
	assert.deepEqual(content, { chatTheme: { wallpaper: { kind: 'default', isDoodleEnabled: true } } })
	assert.throws(
		() => chats.buildDirectChatThemeContent({ wallpaper: { kind: 'bogus' } }),
		(err) => err.code === 'content/invalid-chat-theme'
	)
	await assert.rejects(
		() => chats.setDirectChatWallpaper('628222@s.whatsapp.net'),
		(err) => err.code === 'service/unsupported'
	)
})

test('D-1704-J: a custom-image wallpaper theme carries the recorded media fields', () => {
	const content = {
		chatTheme: {
			wallpaper: {
				kind: 'customImage',
				directPath: '/wp/abc',
				mediaKey: new Uint8Array(32).fill(7),
				fileEncSha256: new Uint8Array(32).fill(8),
				fileSha256: new Uint8Array(32).fill(9),
				dimLevel: 0.25
			}
		}
	}
	assert.deepEqual(parseMessageProto(buildMessageProto(content)).content, content)
})

// ---- D-1710-B / D-1767-D / D-1767-D addendum 1: native-flow vocabulary ----------

test('D-1710-B + D-1767-D + D-1767-D add.1: the recorded button vocabulary is complete and validated', () => {
	assert.equal(NATIVE_FLOW_BUTTON_NAMES.size, 35)
	for (const name of ['flow', 'cta_reminder', 'send_location', 'catalog_message', 'review_order', 'payment_status', 'cta_open_webview']) {
		assert.ok(NATIVE_FLOW_BUTTON_NAMES.has(name), `D-1710-B name ${name}`)
	}

	for (const name of ['cta_call', 'payment_info']) {
		assert.ok(NATIVE_FLOW_BUTTON_NAMES.has(name), `D-1767-D name ${name}`)
	}

	for (const name of ['booking_confirmation', 'order_status', 'cta_catalog', 'galaxy_message', 'mpm', 'a2ui_reply_action', 'form_message']) {
		assert.ok(NATIVE_FLOW_BUTTON_NAMES.has(name), `D-1767-D add.1 name ${name}`)
	}

	const check = checkNativeFlowButtons([{ name: 'cta_call' }, { name: 'flow' }])
	assert.deepEqual(check.names, ['cta_call', 'flow'])
	assert.deepEqual(check.androidOnlyNames, ['flow'])
	assert.ok(WEB_SUPPORTED_INTERACTIVE_FLOWS.has('cta_call'))
	assert.throws(
		() => checkNativeFlowButtons([{ name: 'not_a_real_button' }]),
		(err) => err.code === 'content/native-flow-unknown-button'
	)
})

test('D-1767-D add.1: button limits and the quick_reply mixing rule are enforced', () => {
	assert.throws(
		() => checkNativeFlowButtons(Array.from({ length: 11 }, () => ({ name: 'quick_reply' }))),
		(err) => err.code === 'content/native-flow-button-limit'
	)
	assert.throws(
		() => checkNativeFlowButtons(Array.from({ length: 4 }, () => ({ name: 'cta_url' }))),
		(err) => err.code === 'content/native-flow-button-limit'
	)
	assert.throws(
		() => checkNativeFlowButtons([{ name: 'quick_reply' }, { name: 'cta_url' }]),
		(err) => err.code === 'content/native-flow-button-mixing'
	)
	assert.deepEqual(checkNativeFlowButtons(Array.from({ length: 10 }, () => ({ name: 'quick_reply' }))).names.length, 10)
})

// ---- D-1767-A: enriched biz node --------------------------------------------------

test('D-1767-A: the biz companion node always carries quality_control and the right flow child', () => {
	const generic = buildBizCompanionNode({ interactive: { bodyText: 'x', buttons: [{ name: 'cta_url', paramsJson: '{}' }] } }, '1700000000')
	assert.equal(generic.tag, 'biz')
	const qc = generic.content.find((child) => child.tag === 'quality_control')
	assert.ok(qc)
	assert.match(qc.attrs.decision_id, /^[0-9a-f]{40}$/)
	assert.equal(qc.attrs.decision_source, 'df')
	const interactive = generic.content.find((child) => child.tag === 'interactive')
	assert.deepEqual(interactive.attrs, { v: '9', native_flow_name: 'mixed' })

	const named = buildBizCompanionNode({ interactive: { bodyText: 'x', buttons: [{ name: 'send_location', paramsJson: '{}' }] } }, '1700000000')
	assert.deepEqual(named.content.find((child) => child.tag === 'interactive').attrs, { v: '2', native_flow_name: 'send_location' })

	const list = buildBizCompanionNode(
		{ list: { title: 't', buttonText: 'b', sections: [{ rows: [{ title: 'r', rowId: 'r1' }] }] } },
		'1700000000'
	)
	assert.deepEqual(list.content.find((child) => child.tag === 'list').attrs, { v: '2', native_flow_name: 'product_list' })

	const pay = buildBizCompanionNode({ interactive: { bodyText: 'x', buttons: [{ name: 'review_and_pay', paramsJson: '{}' }] } }, '1700000000')
	assert.equal(pay.attrs.native_flow_name, 'order_details')
})

// ---- D-1767-B: quiz poll wire marker ------------------------------------------------

test('D-1767-B: a quiz poll plan carries polltype quiz_creation and is newsletter-only', () => {
	const plan = buildQuizPollSendPlan({ name: 'Kuis', values: ['A', 'B'], correctAnswer: 'A' }, '120363000@newsletter')
	assert.deepEqual(plan.metaNode, { tag: 'meta', attrs: { polltype: 'quiz_creation' } })
	assert.equal(plan.contenttype, 'text')
	assert.equal(plan.descriptor.correctAnswerIndex, 0)
	assert.throws(
		() => buildQuizPollSendPlan({ name: 'Kuis', values: ['A', 'B'] }, '628222@s.whatsapp.net'),
		(err) => err.code === 'runtime/quiz-newsletter-only'
	)
	assert.throws(
		() => buildQuizPollSendPlan({ name: 'Kuis', values: ['A', 'B'] }, '120363001@g.us'),
		(err) => err.code === 'runtime/quiz-newsletter-only'
	)
})

// ---- D-1698-C: newsletter subscribed list + batch ------------------------------------

const mexResponder = (payloadByQueryId) => (queryNode) => {
	const queryChild = queryNode.content[0]
	const queryId = queryChild.attrs.query_id
	const data = payloadByQueryId[queryId]
	if (data === undefined) {
		return node('iq', { type: 'error' }, [node('error', { code: '500', text: 'no fake payload' })])
	}

	return iqResult([node('result', {}, JSON.stringify({ data }))])
}

test('D-1698-C: fetchSubscribedNewsletters uses the recorded query id and parses the list', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		'6388546374527196': {
			xwa2_newsletter_subscribed: [
				{ id: '111@newsletter', thread_metadata: { name: { text: 'One' } } },
				{ id: '222@newsletter', thread_metadata: { name: { text: 'Two' } } }
			]
		}
	})
	const newsletter = new NewsletterService(port)
	const list = await newsletter.fetchSubscribedNewsletters()
	assert.deepEqual(
		list.map((entry) => entry.id),
		['111@newsletter', '222@newsletter']
	)
	assert.equal(port.queries[0].content[0].attrs.query_id, '6388546374527196')
	assert.deepEqual(parseNewsletterSubscribedList([{ id: '333@newsletter', name: 'Three' }])[0].name, 'Three')
	assert.throws(
		() => parseNewsletterSubscribedList({ nope: true }),
		(err) => err.code === 'service/invalid-response'
	)
})

test('D-1698-C: batch actions run sequentially with the recorded cap and per-channel outcomes', async () => {
	const port = new FakePort()
	port.responder = (queryNode) => {
		const queryChild = queryNode.content[0]
		const body = JSON.parse(Buffer.from(queryChild.content).toString('utf-8'))
		if (body.variables?.newsletter_id === '222@newsletter') {
			return node('iq', { type: 'error' }, [node('error', { code: '500', text: 'fake failure' })])
		}

		return iqResult([node('result', {}, JSON.stringify({ data: { xwa2_newsletter_join_v2: { id: '111@newsletter' } } }))])
	}
	const newsletter = new NewsletterService(port)
	const sleeps = []
	const outcomes = await newsletter.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], {
		sleep: async (ms) => {
			sleeps.push(ms)
		}
	})
	// The second channel's payload is absent from the fake, so its Mex
	// call fails — the batch reports it and does not abort.
	assert.equal(outcomes.length, 2)
	assert.deepEqual(outcomes[0], { jid: '111@newsletter', ok: true })
	assert.equal(outcomes[1].ok, false)
	assert.equal(typeof outcomes[1].errorCode, 'string')
	assert.deepEqual(sleeps, [550])
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', Array.from({ length: 101 }, (_, i) => `${1000 + i}@newsletter`)),
		(err) => err.code === 'service/invalid-request'
	)
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', ['628222@s.whatsapp.net']),
		(err) => err.code === 'service/invalid-request'
	)
})

// ---- D-1703-A: plaintext channel receive ------------------------------------------------

const makeMessagesService = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (entry) => events.decryptFailures.push(entry))
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	return { port, events, service }
}

test('D-1703-A: a channel stanza with a plaintext child is decoded, committed and announced', async () => {
	const { port, events, service } = makeMessagesService()
	const protoBytes = buildMessageProto({ text: 'Pengumuman channel' })
	port.inject(
		node('message', { from: '120363000@newsletter', id: 'STANZA1', server_id: 'SRV-1', t: '1700000000', participant: '628222@s.whatsapp.net' }, [
			node('plaintext', {}, protoBytes)
		])
	)
	await settle()
	assert.equal(events.upserts.length, 1)
	assert.equal(events.upserts[0].id, 'SRV-1')
	assert.equal(events.upserts[0].chatId, '120363000@newsletter')
	assert.deepEqual(events.upserts[0].content, { text: 'Pengumuman channel' })
	assert.equal(events.upserts[0].timestamp, 1700000000000)
	assert.equal(service.messageStore.get('120363000@newsletter', 'SRV-1').content.text, 'Pengumuman channel')
	assert.equal(port.sent.filter((sent) => sent.tag === 'receipt').length, 0, 'no receipt is sent to a channel')
	service.dispose()
})

test('D-1703-A: a channel stanza without a plaintext child keeps the HB-691 structural rejection', async () => {
	const { port, events, service } = makeMessagesService()
	port.inject(
		node('message', { from: '120363000@newsletter', id: 'STANZA2' }, [
			node('enc', { v: '2', type: 'msg' }, new Uint8Array([1, 2, 3]))
		])
	)
	await settle()
	assert.equal(events.upserts.length, 0)
	assert.equal(events.decryptFailures.length, 1)
	assert.equal(events.decryptFailures[0].code, 'messages/unsupported-chat')
	service.dispose()
})

// ---- D-1703-B: newsletter media upload paths ----------------------------------------------

test('D-1703-B: a newsletter upload uses the recorded newsletter path and thumb flag', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])])
	const urls = []
	const fakeFetch = async (url, init) => {
		urls.push(url)
		const body = new TextEncoder().encode(JSON.stringify({ direct_path: '/newsletter/newsletter-image/abc', url: 'https://mmg.whatsapp.net/newsletter/newsletter-image/abc' }))
		return {
			ok: true,
			status: 200,
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
		}
	}

	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	await media.uploadMedia(new TextEncoder().encode('image bytes'), { mediaType: 'image', newsletter: true })
	assert.ok(urls[0].startsWith('https://mmg.whatsapp.net/newsletter/newsletter-image/'), urls[0])
	assert.ok(urls[0].includes('server_thumb_gen=1'), urls[0])
	// D-1768-A supersedes the old sticker gap: a newsletter sticker
	// upload now resolves through the derived newsletter image path
	// (stickers upload as images, exactly as in the /mms/ table).
	await media.uploadMedia(new TextEncoder().encode('sticker bytes'), { mediaType: 'sticker', newsletter: true })
	assert.ok(urls[1].startsWith('https://mmg.whatsapp.net/newsletter/newsletter-image/'), urls[1])
	assert.ok(urls[1].includes('server_thumb_gen=1'), urls[1])
	// HB-965: a newsletter gif now resolves through the derived
	// newsletter video path (a gif uploads as a video in the /mms/
	// table, so the newsletter derivation mirrors it).
	await media.uploadMedia(new TextEncoder().encode('gif bytes'), { mediaType: 'gif', newsletter: true })
	assert.ok(urls[2].startsWith('https://mmg.whatsapp.net/newsletter/newsletter-video/'), urls[2])
	// A kind with no recorded newsletter path still refuses.
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('x'), { mediaType: 'wallpaper', newsletter: true }),
		(err) => err.code === 'service/unsupported'
	)
})

// ---- D-1703-C: group metadata cache ----------------------------------------------------------

test('D-1703-C: group metadata is cached, coalesced and invalidated by the service own mutations', async () => {
	const port = new FakePort()
	let queries = 0
	// The responder answers for the group actually queried: the
	// service refuses metadata naming a different group than
	// requested (HB-1007), so a fixed-id reply to the 99999 fetch
	// below is a fixture error, not a coalescing result.
	port.responder = (queried) => {
		queries += 1
		return groupResponse(queried.attrs.to)
	}
	const groups = new GroupsService(port)
	const first = await groups.getGroupMetadata('12345@g.us')
	const second = await groups.getGroupMetadata('12345@g.us')
	assert.equal(queries, 1, 'the second fetch is served from the cache')
	assert.deepEqual(second, first)

	// Two plain concurrent fetches coalesce into one query; a fresh
	// fetch deliberately bypasses both cache and coalescing, so it
	// queries again (the old fresh+plain pair never coalesced).
	const [a, b] = await Promise.all([groups.getGroupMetadata('99999@g.us'), groups.getGroupMetadata('99999@g.us')])
	assert.equal(a.id, '99999@g.us')
	assert.equal(b.id, '99999@g.us')
	assert.equal(queries, 2, 'the concurrent fetches coalesced into one query')
	const freshFetch = await groups.getGroupMetadata('99999@g.us', { fresh: true })
	assert.equal(freshFetch.id, '99999@g.us')
	assert.equal(queries, 3, 'the fresh fetch bypassed the cache and queried again')

	port.responder = (queried) => {
		queries += 1
		if (queried.content?.[0]?.tag === 'add') {
			return iqResult([node('add', {}, [node('participant', { jid: '628222@s.whatsapp.net' })])])
		}

		return groupResponse(queried.attrs.to)
	}
	const before = queries
	await groups.participantsUpdate('12345@g.us', ['628222@s.whatsapp.net'], 'add')
	await groups.getGroupMetadata('12345@g.us')
	assert.ok(queries > before + 1, 'participantsUpdate invalidated the cached entry, so the next fetch queries again')
	groups.dispose()
	assert.equal(groups.getGroupMetadata.length >= 0, true)
})

// ---- D-1704-C addendum 1: channel status publish + decode ---------------------------------------

test('D-1704-C add.1: the publish stanza is a top-level status node with a plaintext child, and it decodes back', () => {
	const publish = buildChannelStatusPublishNode({ jid: '120363000@newsletter', id: 'STATUS-1', content: { text: 'Halo status' } })
	assert.equal(publish.tag, 'status')
	assert.deepEqual(publish.attrs, { to: '120363000@newsletter', id: 'STATUS-1', type: 'text' })
	assert.equal(publish.content[0].tag, 'plaintext')
	assert.deepEqual(parseMessageProto(publish.content[0].content).content, { text: 'Halo status' })

	const received = parseChannelStatusNode(
		node('status', { from: '120363000@newsletter', id: 'STATUS-1', type: 'text', t: '1700000001' }, [node('plaintext', {}, publish.content[0].content)])
	)
	assert.equal(received.id, 'STATUS-1')
	assert.equal(received.channelJid, '120363000@newsletter')
	assert.equal(received.messageTimestamp, 1700000001000)
	assert.deepEqual(received.content, { text: 'Halo status' })
	assert.throws(
		() => parseChannelStatusNode(node('status', { from: '628222@s.whatsapp.net', id: 'X' }, [])),
		(err) => err.code === 'newsletter-status/invalid-status-node'
	)

	const port = new FakePort()
	const sender = makeNewsletterStatusSender(port)
	sender.publishChannelStatus({ jid: '120363000@newsletter', id: 'STATUS-2', content: { text: 'Lagi' } })
	assert.equal(port.sent[0].tag, 'status')
	assert.equal(port.sent[0].attrs.id, 'STATUS-2')
})

// ---- D-1704-K: app-state deviceIndex ---------------------------------------------------------------

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: seed('key-id'),
		indexKey: seed('index'),
		valueEncryptionKey: seed('value-enc'),
		valueMacKey: seed('value-mac'),
		snapshotMacKey: seed('snapshot-mac'),
		patchMacKey: seed('patch-mac')
	}
}

test('D-1704-K: a patch spec with deviceIndex stamps SyncdPatch field 8; without it the patch has no field 8', () => {
	const patcher = new AppStatePatcher(new FakePort(), { keys: () => testKeys() })
	const spec = {
		collection: 'regular_low',
		index: ['archive', '628222@s.whatsapp.net'],
		apiVersion: 3,
		operation: 'SET',
		actionField: 7,
		actionInner: new Uint8Array([1])
	}
	const patchBytesOf = (built) => built.content[0].content[0].content[0].content
	const withIndex = readProtoFields(patchBytesOf(patcher.buildPatchNode({ ...spec, deviceIndex: 3 })))
	assert.equal(withIndex.find((field) => field.field === 8)?.varint, 3n)
	const without = readProtoFields(patchBytesOf(patcher.buildPatchNode(spec)))
	assert.equal(without.find((field) => field.field === 8), undefined)
	assert.throws(
		() => patcher.buildPatchNode({ ...spec, deviceIndex: -1 }),
		(err) => err.code === 'service/invalid-request'
	)
})

// ---- D-1709-B: status store ---------------------------------------------------------------------------

test('D-1709-B: status entries extract, save, list per author and fetch in bulk', () => {
	// Batch 3.0.26 item 114 (HB-974 addendum 63) binds the
	// status author to a digit user address — the fixture
	// authors are digit user addresses now.
	const store = makeStatusStore({ maxEntries: 2 })
	const message = (id, from, timestamp) => ({ id, chatId: 'status@broadcast', from, fromMe: false, content: { text: `s-${id}` }, timestamp })
	assert.equal(extractStatusEntry({ ...message('1', '628111@s.whatsapp.net', 100), chatId: '628222@s.whatsapp.net' }), undefined)
	assert.equal(store.saveStatus(message('1', '628111@s.whatsapp.net', 100)).author, '628111@s.whatsapp.net')
	const saved = store.fetchStatuses([message('2', '628222@s.whatsapp.net', 300), message('3', '628111@s.whatsapp.net', 200), { ...message('4', '628111@s.whatsapp.net', 400), chatId: 'x@g.us' }])
	assert.equal(saved.length, 2, 'the non-broadcast message is not a status entry')
	assert.equal(store.size, 2, 'the store bound evicted the oldest entry')
	assert.deepEqual(
		store.getStatuses('628111@s.whatsapp.net').map((entry) => entry.id),
		['3']
	)
	assert.deepEqual(
		store.getStatuses().map((entry) => entry.id),
		['2', '3']
	)
})

// ---- D-1741-A: BugLogs ------------------------------------------------------------------------------------

test('D-1741-A: BugLogs records failures in a 50-entry ring, rethrows unchanged and honours the on/off switch', async () => {
	const boom = new Error('kaput')
	boom.code = 'x/failed'
	const target = {
		async fail() {
			throw boom
		},
		async ok() {
			return 7
		},
		label: 'sock'
	}
	const lines = []
	const logs = createBugLogs(target, { sink: (line) => lines.push(line), now: () => 1234 })
	assert.equal(logs.target.label, 'sock')
	assert.equal(await logs.target.ok(), 7)
	await assert.rejects(() => logs.target.fail('a'.repeat(100)), (err) => err === boom)
	assert.equal(logs.recent().length, 1)
	assert.equal(logs.recent()[0].method, 'fail')
	assert.equal(logs.recent()[0].statusCode, 'x/failed')
	assert.equal(logs.recent()[0].at, 1234)
	assert.ok(logs.recent()[0].argsSummary.length <= 61)
	assert.equal(lines.length, 1)

	for (let i = 0; i < 55; i++) {
		await assert.rejects(() => logs.target.fail())
	}

	assert.equal(logs.recent().length, MAX_BUG_LOG_ENTRIES)
	logs.setEnabled(false)
	assert.equal(logs.isEnabled(), false)
	await assert.rejects(() => logs.target.fail())
	assert.equal(logs.recent().length, MAX_BUG_LOG_ENTRIES, 'a disabled wrapper records nothing new')
})

// ---- D-1741-B/C/D: USync protocols ---------------------------------------------------------------------------

const usyncResponder = (userContent) => (queried) =>
	iqResult([node('usync', {}, [node('list', {}, [node('user', { jid: '628222@s.whatsapp.net' }, userContent)])])])

test('D-1741-B: the business protocol builds the recorded query and parses verified name + profile tag', async () => {
	const port = new FakePort()
	port.responder = usyncResponder([
		node('business', {}, [node('verified_name', { level: '1' }, new TextEncoder().encode('Toko Berkah')), node('profile', { tag: 'retail' })])
	])
	const contacts = new ContactsService(port)
	const info = await contacts.fetchBusinessInfo('628222@s.whatsapp.net')
	assert.equal(info.verifiedName, 'Toko Berkah')
	assert.equal(info.verifiedLevel, '1')
	assert.equal(info.profileTag, 'retail')
	assert.equal(info.pnJid, '628222@s.whatsapp.net')
	const query = port.queries[0].content[0].content[0]
	assert.equal(query.tag, 'query')
	assert.equal(query.content[0].tag, 'business')
	assert.deepEqual(
		query.content[0].content.map((child) => child.tag),
		['verified_name', 'profile']
	)
	assert.equal(query.content[0].content[1].attrs.v, '2')
})

test('D-1741-C: the sidelist protocol queries with LID addressing and parses the entry type', async () => {
	const port = new FakePort()
	port.responder = usyncResponder([node('side_list', { type: 'delete' })])
	const contacts = new ContactsService(port)
	const info = await contacts.fetchSidelistInfo('628222@s.whatsapp.net')
	assert.equal(info.type, 'delete')
	const query = port.queries[0].content[0].content[0]
	assert.equal(query.content[0].tag, 'sidelist')
	assert.equal(query.content[0].attrs.addressing_mode, 'lid')
})

test('D-1741-D: the feature protocol sends one child per recorded feature and parses the flag map', async () => {
	const port = new FakePort()
	port.responder = usyncResponder([node('feature', {}, [node('voip', { value: 'true' }), node('encrypt_v2', { value: 'true' }), node('document', { value: 'false' })])])
	const contacts = new ContactsService(port)
	const info = await contacts.fetchDeviceFeatures('628222@s.whatsapp.net')
	assert.deepEqual(info.features, { voip: 'true', encrypt_v2: 'true', document: 'false' })
	const query = port.queries[0].content[0].content[0]
	assert.equal(query.content[0].tag, 'feature')
	assert.equal(query.content[0].content.length, 11)
	assert.ok(query.content[0].content.some((child) => child.tag === 'multi_agent'))
})
