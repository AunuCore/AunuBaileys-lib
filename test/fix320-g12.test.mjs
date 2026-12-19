// fix320-g12.test.mjs — batch 3.0.20 group G12 regression tests:
// HB-795 addenda 8-27 (duplicate collections not deduped).
// Duplicated ids, participants, mentions, options, handlers,
// registrations and enumeration entries used to ride the wire,
// the emit, the return value or the lifecycle twice. Every
// trial below asserts the first copy wins and a duplicate
// spends no budget, mirroring the heartbeat probe scenarios
// (runs 2683-2722). Facets already closed by the HB-982
// cap-counts-unique fixes (roster/notifications add. 9,
// status batch add. 14, readMessages/receipts add. 15,
// media hosts add. 20, retired ids add. 21) are asserted
// here as the named addendum's regression coverage.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { ServiceHost } from '../dist/esm/services/host.js'
import { MediaService } from '../dist/esm/services/media.js'
import { ButtonBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import {
	NewsletterService,
	parseNewsletterInsights,
	parseNewsletterPendingInvites,
	parseNewsletterSubscribedList
} from '../dist/esm/services/newsletter.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { makeStatusStore } from '../dist/esm/services/status-store.js'
import { buildExifChunkData, buildStickerExifPayload, readStickerExifFromWebP, writeWebpExif } from '../dist/esm/services/sticker-exif.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iq = (content) => node('iq', { type: 'result' }, content)
const mex = (path, payload) => iq([node('result', {}, JSON.stringify({ data: { [path]: payload } }))])

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder
		this.handler = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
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
}

const groupNode = (id, subject = 'S', participants = [], extra = []) =>
	node('group', { id, subject }, [...participants.map((p) => node('participant', p)), ...extra])

const outcomePort = () =>
	new FakePort((queried) => {
		const batch = queried.content[0].content
		return iq([node('add', {}, batch.map((p) => node('participant', { jid: p.attrs.jid })))])
	})

const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

// ---- HB-795 add. 8 ------------------------------------------------------------

test('HB-795 add. 8: a duplicated community id in one bulk response keeps the first copy', async () => {
	const nodes = [
		node('community', { id: '555@g.us', subject: 'First' }, []),
		node('community', { id: '555@g.us', subject: 'Second' }, [])
	]
	const svc = new CommunitiesService(new FakePort(() => iq([node('communities', {}, nodes)])))
	const result = await svc.communityFetchAllParticipating()
	assert.equal(result['555@g.us'].subject, 'First')
	assert.deepEqual(Object.keys(result), ['555@g.us'])
})

test('HB-795 add. 8 control: distinct community ids both land', async () => {
	const nodes = [
		node('community', { id: '555@g.us', subject: 'First' }, []),
		node('community', { id: '556@g.us', subject: 'Other' }, [])
	]
	const svc = new CommunitiesService(new FakePort(() => iq([node('communities', {}, nodes)])))
	const result = await svc.communityFetchAllParticipating()
	assert.equal(result['555@g.us'].subject, 'First')
	assert.equal(result['556@g.us'].subject, 'Other')
})

// ---- HB-795 add. 9 ------------------------------------------------------------

test('HB-795 add. 9: duplicated roster entries keep the first copy and its admin flag', () => {
	const meta = parseGroupNode(
		groupNode('111@g.us', 'S', [{ jid: '628628@s.whatsapp.net', type: 'admin' }, { jid: '628628@s.whatsapp.net' }, { jid: '628629@s.whatsapp.net' }])
	)
	assert.equal(meta.participants.length, 2)
	assert.equal(meta.participants[0].admin, 'admin')
	const community = parseCommunityNode(
		node('community', { id: '111@g.us', subject: 'S' }, [
			node('participant', { jid: '628628@s.whatsapp.net' }),
			node('participant', { jid: '628628@s.whatsapp.net', type: 'admin' })
		])
	)
	assert.equal(community.participants.length, 1)
	assert.equal(community.participants[0].admin, undefined)
})

test('HB-795 add. 9: a duplicated linked group id is listed once, first subject wins', async () => {
	let call = 0
	const port = new FakePort(() => {
		call += 1
		return call === 1
			? iq([groupNode('111@g.us', 'S', [], [node('parent', {})])])
			: iq([
					node('sub_groups', {}, [
						node('group', { id: '222@g.us', subject: 'First' }, []),
						node('group', { id: '222@g.us', subject: 'Second' }, [])
					])
				])
	})
	const result = await new CommunitiesService(port).communityFetchLinkedGroups('111@g.us')
	assert.deepEqual(
		result.linkedGroups.map((g) => [g.id, g.subject]),
		[['222@g.us', 'First']]
	)
})

test('HB-795 add. 9: duplicated notification participants and devices emit once', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const participantEvents = []
	const deviceEvents = []
	bus.on('group-participants.update', (e) => participantEvents.push(e))
	const svc = new NotificationsService(port, bus, { onDevicesUpdate: (u) => deviceEvents.push(u) })
	svc.start()
	port.handler(
		node('notification', { from: '111@g.us', id: 'n2', type: 'w:gp2', participant: '628628@s.whatsapp.net' }, [
			node('add', {}, [node('participant', { jid: '628629@s.whatsapp.net' }), node('participant', { jid: '628629@s.whatsapp.net' })])
		])
	)
	port.handler(
		node('notification', { from: '628628@s.whatsapp.net', id: 'n3', type: 'devices' }, [
			node('add', {}, [node('device', { jid: '628628:1@s.whatsapp.net' }), node('device', { jid: '628628:1@s.whatsapp.net' })])
		])
	)
	await tick(10)
	assert.deepEqual(participantEvents[0].participants, ['628629@s.whatsapp.net'])
	assert.deepEqual(deviceEvents[0].devices, ['628628:1@s.whatsapp.net'])
	svc.dispose()
})

// ---- HB-795 add. 10 / 27 -------------------------------------------------------

test('HB-795 add. 10: a duplicated mention encodes once, distinct mentions keep both', () => {
	const dup = parseMessageProto(buildMessageProto({ extendedText: { text: 'hi', mentions: [PEER, PEER] } }))
	assert.equal(dup.content.extendedText.mentions.length, 1)
	const distinct = parseMessageProto(buildMessageProto({ extendedText: { text: 'hi', mentions: [PEER, '628333@s.whatsapp.net'] } }))
	assert.equal(distinct.content.extendedText.mentions.length, 2)
})

test('HB-795 add. 10: a duplicated poll option name is refused, distinct options encode', () => {
	assert.throws(
		() => buildMessageProto({ pollCreation: { name: 'q', options: ['a', 'a'] } }),
		hasCode('content/invalid-poll-options')
	)
	const ok = parseMessageProto(buildMessageProto({ pollCreation: { name: 'q', options: ['a', 'b'] } }))
	assert.deepEqual(ok.content.pollCreation.options, ['a', 'b'])
})

test('HB-795 add. 10: interactive buttons sharing one cta id encode once', () => {
	const parsed = parseMessageProto(
		buildMessageProto({
			interactive: {
				bodyText: 'x',
				buttons: [
					{ name: 'cta', paramsJson: '{"id":"a"}' },
					{ name: 'cta', paramsJson: '{"id":"a"}' },
					{ name: 'cta', paramsJson: '{"id":"b"}' }
				]
			}
		})
	)
	assert.equal(parsed.content.interactive.buttons.length, 2)
})

test('HB-795 add. 27: the mention field is written once and a duplicated poll option never encodes', () => {
	const bytes = buildMessageProto({ extendedText: { text: 'hi', mentions: [PEER, PEER, PEER] } })
	const occurrences = Buffer.from(bytes).toString('latin1').split(PEER).length - 1
	assert.equal(occurrences, 1)
	assert.throws(
		() => buildMessageProto({ pollCreation: { name: 'q', options: ['x', 'y', 'x'] } }),
		hasCode('content/invalid-poll-options')
	)
})

// ---- HB-795 add. 11 ------------------------------------------------------------

test('HB-795 add. 11: the same handler subscribed twice to one event runs once per emit', () => {
	const bus = new TypedBus()
	let hits = 0
	const handler = () => {
		hits += 1
	}
	bus.on('connection', handler)
	bus.on('connection', handler)
	assert.equal(bus.listenerCount('connection'), 1)
	bus.emit('connection', {})
	assert.equal(hits, 1)
	bus.dispose()
})

test('HB-795 add. 11 control: distinct handlers both run, and one unsubscribe removes the shared registration', () => {
	const bus = new TypedBus()
	let a = 0
	let b = 0
	const off = bus.on('connection', () => {
		a += 1
	})
	bus.on('connection', () => {
		b += 1
	})
	bus.emit('connection', {})
	assert.equal(a, 1)
	assert.equal(b, 1)
	off()
	bus.emit('connection', {})
	assert.equal(a, 1)
	assert.equal(b, 2)
	bus.dispose()
})

// ---- HB-795 add. 12 ------------------------------------------------------------

test('HB-795 add. 12: createGroup sends a duplicated participant once', async () => {
	const port = new FakePort(() => iq([groupNode('999@g.us')]))
	await new GroupsService(port).createGroup('S', ['628628@s.whatsapp.net', '628628@s.whatsapp.net', '628629@s.whatsapp.net'])
	assert.deepEqual(
		port.queries.at(-1).content[0].content.map((p) => p.attrs.jid),
		['628628@s.whatsapp.net', '628629@s.whatsapp.net']
	)
})

test('HB-795 add. 12: participantsUpdate sends and answers a duplicated participant once', async () => {
	const port = outcomePort()
	const out = await new GroupsService(port).participantsUpdate('111@g.us', ['628628@s.whatsapp.net', '628628@s.whatsapp.net'], 'add')
	assert.equal(port.queries.at(-1).content[0].content.length, 1)
	assert.equal(out.length, 1)
})

test('HB-795 add. 12: favorites patch and emit a duplicated chat once', async () => {
	const patches = []
	const patcher = {
		async applyPatch(spec) {
			patches.push(spec)
		}
	}
	const bus = new TypedBus()
	const emits = []
	bus.on('chats.update', (e) => emits.push(e))
	await new ChatsService(new FakePort(), bus, patcher).addToFavorites(['628628@s.whatsapp.net', '628628@s.whatsapp.net'])
	assert.equal(patches.length, 1)
	assert.deepEqual(
		emits.at(-1).chats.map((c) => c.id),
		['628628@s.whatsapp.net']
	)
	bus.dispose()
})

test('HB-795 add. 12: a duplicated batch channel is acted on once, duplicated metrics depart once', async () => {
	const batchPort = new FakePort(() => mex('xwa2_newsletter_join_v2', {}))
	const outcomes = await new NewsletterService(batchPort).newsletterBatchAction('follow', ['111@newsletter', '111@newsletter'], { delayMs: 0 })
	assert.equal(batchPort.queries.length, 1)
	assert.equal(outcomes.length, 1)
	const insightsPort = new FakePort(() => mex('xwa2_newsletter_insights', []))
	await new NewsletterService(insightsPort).fetchInsights('111@newsletter', [1, 1, '1'])
	const rawBody = insightsPort.queries.at(-1).content[0].content
	const body = JSON.parse(typeof rawBody === 'string' ? rawBody : new TextDecoder().decode(rawBody))
	assert.deepEqual(body.variables.metric_ids, ['1'])
})

// ---- HB-795 add. 13 ------------------------------------------------------------

const webp = () => {
	const bits = 9 | (9 << 14)
	// Batch 3.0.25 amendment (item 210): VP8L data carries a
	// byte past the 5-byte header (size 6, no pad byte).
	const chunk = new Uint8Array([0x56, 0x50, 0x38, 0x4c, 6, 0, 0, 0, 0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff, 0])
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	const size = out.length - 8
	out[4] = size & 0xff
	out[5] = (size >> 8) & 0xff
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

test('HB-795 add. 13: sticker EXIF emojis dedupe on write and on read', () => {
	const payload = buildStickerExifPayload({ emojis: ['\u{1F600}', '\u{1F600}', '\u{1F525}'] })
	assert.deepEqual(JSON.parse(new TextDecoder().decode(payload.subarray(26))).emojis, ['\u{1F600}', '\u{1F525}'])
	const stamped = writeWebpExif(webp(), buildExifChunkData({ emojis: ['\u{1F600}', '\u{1F600}'] }))
	assert.deepEqual(readStickerExifFromWebP(stamped).emojis, ['\u{1F600}'])
})

test('HB-795 add. 13: a duplicated placeholder-resend entry counts once in the remembered total', () => {
	const voMessage = () => ({
		id: 'm1',
		chatId: '628628@s.whatsapp.net',
		from: '628628@s.whatsapp.net',
		fromMe: false,
		timestamp: 1,
		viewOnce: 'v2',
		content: { image: { mediaKey: new Uint8Array(32).fill(3), url: 'https://mmg.whatsapp.net/v/x', caption: 'cap' } }
	})
	const dl = new ViewOnceDownloader(async () => new Uint8Array([9]))
	assert.equal(dl.onPlaceholderResend([voMessage(), voMessage()]), 1)
	assert.equal(dl.recentMessages.size, 1)
})

// ---- HB-795 add. 14 ------------------------------------------------------------

test('HB-795 add. 14: a duplicated status in one fetch batch is saved and reported once', () => {
	const msg = () => ({ id: 's1', chatId: 'status@broadcast', from: '628628@s.whatsapp.net', fromMe: false, timestamp: 1000, content: { text: 'hi' } })
	const store = makeStatusStore()
	const saved = store.fetchStatuses([msg(), msg(), msg()])
	assert.equal(saved.length, 1)
	assert.equal(store.size, 1)
	assert.equal(store.getStatuses().length, 1)
	const direct = makeStatusStore()
	const entry = { id: 's1', author: '628628@s.whatsapp.net', timestamp: 1000, content: { text: 'hi' } }
	assert.equal(direct.fetchStatuses([entry, { ...entry }]).length, 1)
})

// ---- HB-795 add. 15 ------------------------------------------------------------

function makeMessagesService(store) {
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => ({ kind: 'skmsg', body: new Uint8Array([1]) }),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => {
			throw new Error('no bundle')
		},
		identityKeyPair: async () => ({ publicKey: new Uint8Array(33).fill(5) }),
		registrationId: async () => 7,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(n) {
			this.sent.push(n)
		},
		onNode(tag, h) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(h)
			return () => this.handlers.get(tag).delete(h)
		},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		inject(n) {
			for (const h of [...(this.handlers.get(n.tag) ?? [])]) {
				h(n)
			}
		}
	}
	const bus = new TypedBus()
	const receiptUpdates = []
	bus.on('message-receipt.update', (e) => receiptUpdates.push(e))
	const service = new MessagesService(port, bus, { sleep: async () => {}, ...(store ? { store } : {}) })
	service.start()
	return { port, bus, receiptUpdates, service }
}

test('HB-795 add. 15: readMessages sends one receipt for a duplicated id', async () => {
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'IN1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 })
	const { port, service } = makeMessagesService(store)
	const sent = await service.readMessages(PEER, ['IN1', 'IN1', 'IN1'])
	assert.equal(sent, 1)
	assert.equal(port.sent.filter((n) => n.tag === 'receipt').length, 1)
	service.dispose()
})

test('HB-795 add. 15: a duplicated receipt participant announces one receipt', async () => {
	const { port, receiptUpdates, service } = makeMessagesService()
	const entry = () => node('participant', { key: PEER, message_id: 'M1' })
	// HB-723 add. 8: a stated type outside the recorded set
	// earns no emit — 'read' is recorded; delivery is the
	// absent-type form.
	port.inject(node('receipt', { from: GROUP, id: 'M1', type: 'read' }, [node('participants', {}, [entry(), entry(), entry()])]))
	await tick(60)
	assert.equal(receiptUpdates.length, 1)
	assert.equal(receiptUpdates[0].receipts.length, 1)
	assert.deepEqual(receiptUpdates[0].receipts[0], { chatId: GROUP, messageId: 'M1', participant: PEER, type: 'read' })
	service.dispose()
})

// ---- HB-795 add. 16 ------------------------------------------------------------

test('HB-795 add. 16: list rows dedupe by rowId and a duplicated section renders once', () => {
	const rows = parseMessageProto(
		buildMessageProto({ list: { title: 't', buttonText: 'b', sections: [{ title: 's', rows: [{ rowId: 'r1', title: 'a' }, { rowId: 'r1', title: 'a' }] }] } })
	)
	assert.deepEqual(
		rows.content.list.sections[0].rows.map((r) => r.rowId),
		['r1']
	)
	const section = { title: 's', rows: [{ rowId: 'r1', title: 'a' }] }
	const sections = parseMessageProto(buildMessageProto({ list: { title: 't', buttonText: 'b', sections: [section, section] } }))
	assert.equal(sections.content.list.sections.length, 1)
})

test('HB-795 add. 16: duplicated contact cards, button ids and poll-result votes encode once', () => {
	const card = { displayName: 'a', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:a\nEND:VCARD' }
	const contacts = parseMessageProto(buildMessageProto({ contacts: { list: [card, card] } }))
	assert.equal(contacts.content.contacts.list.length, 1)
	const buttons = parseMessageProto(
		buildMessageProto({
			buttons: {
				contentText: 'hi',
				buttons: [
					{ buttonId: 'a', displayText: 'x' },
					{ buttonId: 'a', displayText: 'x' }
				]
			}
		})
	)
	assert.equal(buttons.content.buttons.buttons.length, 1)
	const votes = parseMessageProto(
		buildMessageProto({
			pollResult: {
				name: 'q',
				votes: [
					{ optionName: 'a', count: 1 },
					{ optionName: 'a', count: 1 }
				]
			}
		})
	)
	assert.equal(votes.content.pollResult.votes.length, 1)
})

// ---- HB-795 add. 17 ------------------------------------------------------------

test('HB-795 add. 17: the same service object registered again under a new name is refused', async () => {
	const host = new ServiceHost()
	let starts = 0
	let disposes = 0
	const svc = {
		name: 'one',
		start: () => {
			starts += 1
		},
		dispose: () => {
			disposes += 1
		}
	}
	host.register(svc)
	svc.name = 'two'
	assert.throws(() => host.register(svc), hasCode('config/duplicate-service'))
	await host.startAll()
	assert.equal(host.runningCount, 1)
	await host.disposeAll()
	assert.equal(starts, 1)
	assert.equal(disposes, 1)
})

test('HB-795 add. 17: concurrent resolve() calls share one fetch and one write', async () => {
	let fetches = 0
	let writes = 0
	const store = createVersionStore({
		storage: {
			read: async () => undefined,
			write: async () => {
				writes += 1
			}
		},
		fetchLatest: async () => {
			fetches += 1
			await tick(10)
			return [2, 3000, 1]
		}
	})
	const [a, b] = await Promise.all([store.resolve(), store.resolve()])
	assert.equal(fetches, 1)
	assert.equal(writes, 1)
	assert.deepEqual(a, [2, 3000, 1])
	assert.deepEqual(b, [2, 3000, 1])
})

// ---- HB-795 add. 18 ------------------------------------------------------------

test('HB-795 add. 18: a reseed sweep removes each duplicated address and pin once', async () => {
	const store = new InMemorySignalStore()
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const newIdentity = await donor.identityKeyPair()
	const newReg = await donor.registrationId()
	let pinRemovals = 0
	let sessionRemovals = 0
	// Store slots are pinned at provider construction
	// (HB-975 addendum 53), so overrides land first.
	let pinListed = false
	store.peerIdentityIds = async () => {
		if (pinListed) return []
		pinListed = true
		return Array(50).fill('628111.1')
	}
	const origPin = store.removePeerIdentity.bind(store)
	store.removePeerIdentity = async (id) => {
		pinRemovals += 1
		return origPin(id)
	}
	let sessionListed = false
	store.sessionAddresses = async () => {
		if (sessionListed) return []
		sessionListed = true
		return Array(50).fill('628222.1')
	}
	const origSes = store.removeSession.bind(store)
	store.removeSession = async (a) => {
		sessionRemovals += 1
		return origSes(a)
	}
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	await provider.reseedIdentity({ identity: newIdentity, registrationId: newReg })
	assert.equal(sessionRemovals, 1)
	assert.equal(pinRemovals, 1)
})

// ---- HB-795 add. 19 ------------------------------------------------------------

test('HB-795 add. 19: community create/update send a duplicated participant once', async () => {
	const port = new FakePort(() => iq([groupNode('999@g.us')]))
	await new CommunitiesService(port).communityCreateGroup('S', ['628628@s.whatsapp.net', '628628@s.whatsapp.net', '628629@s.whatsapp.net'], '111@g.us')
	assert.deepEqual(
		port.queries.at(-1).content[0].content.filter((c) => c.tag === 'participant').map((c) => c.attrs.jid),
		['628628@s.whatsapp.net', '628629@s.whatsapp.net']
	)
	const outPort = outcomePort()
	const out = await new CommunitiesService(outPort).communityParticipantsUpdate('111@g.us', ['628628@s.whatsapp.net', '628628@s.whatsapp.net'], 'add')
	assert.equal(outPort.queries.at(-1).content[0].content.length, 1)
	assert.equal(out.length, 1)
})

test('HB-795 add. 19: newsletter parsers dedupe metrics, invites and subscribed channels', () => {
	assert.deepEqual(parseNewsletterInsights([{ metric: 'views', value: 1 }, { metric: 'views', value: 2 }]), [{ metric: 'views', value: 1 }])
	assert.equal(parseNewsletterPendingInvites([{ jid: '123@newsletter' }, { jid: '123@newsletter' }]).length, 1)
	assert.deepEqual(
		parseNewsletterSubscribedList([
			{ id: '123@newsletter', name: 'A' },
			{ id: '123@newsletter', name: 'B' }
		]).map((m) => m.name),
		['A']
	)
})

test('HB-795 add. 19: a duplicated message ref is returned once', async () => {
	const port = new FakePort(() =>
		iq([
			node('message_updates', {}, [
				node('message', { server_id: '1', id: 'a' }),
				node('message', { server_id: '1', id: 'a' })
			])
		])
	)
	const refs = await new NewsletterService(port).fetchMessages('123@newsletter', 10)
	assert.equal(refs.length, 1)
	assert.equal(refs[0].serverId, '1')
})

// ---- HB-795 add. 20 ------------------------------------------------------------

test('HB-795 add. 20: duplicated media_conn hosts keep the first copy and never eat the cap', async () => {
	const connWith = (hostnames) =>
		iq([node('media_conn', { auth: 'abc', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname }, [])))])
	const svcWith = (hostnames) => new MediaService(new FakePort(() => connWith(hostnames)))
	const info = await svcWith(['mmg.whatsapp.net', 'mmg.whatsapp.net', 'mmg2.whatsapp.net']).refreshMediaConn(true)
	assert.deepEqual(
		info.hosts.map((h) => h.hostname),
		['mmg.whatsapp.net', 'mmg2.whatsapp.net']
	)
	const capped = await svcWith([...Array(64).fill('mmg.whatsapp.net'), 'unique.whatsapp.net']).refreshMediaConn(true)
	assert.equal(capped.hosts.length, 2)
	assert.ok(capped.hosts.some((h) => h.hostname === 'unique.whatsapp.net'))
})

test('HB-795 add. 20: a photo descriptor naming one mention twice sends it once', async () => {
	let sent
	// HB-957 addendum 2 fixture amendment: the descriptor hash
	// is the SHA-256 of the bytes handed to the port.
	const descriptor = (bytes, extra = {}) => ({
		url: 'https://mmg.whatsapp.net/v/x',
		mimetype: 'image/webp',
		directPath: '/v/x',
		fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
		// Batch 3.0.25 amendment (item 76): real enc hash.
		fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(3), 'sticker', bytes),
		mediaKey: new Uint8Array(32).fill(3),
		...extra
	})
	const photo = new PhotoReactions({
		upload: async (bytes) => descriptor(bytes, { mentions: ['628628@s.whatsapp.net', '628628@s.whatsapp.net', '628629@s.whatsapp.net'] }),
		send: async (chat, content) => {
			sent = content
		}
	})
	await photo.sendStickerReaction({ chat: '628628@s.whatsapp.net', id: 'm1' }, webp())
	assert.deepEqual(sent.sticker.mentions, ['628628@s.whatsapp.net', '628629@s.whatsapp.net'])
})

// ---- HB-795 add. 21 ------------------------------------------------------------

test('HB-795 add. 21: duplicated retired sender-key ids load once in both stores', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await backend.set('default:retired-sender-key-ids:state1', JSON.stringify(Array(64).fill(7)))
	assert.deepEqual(await makeAuthStateFromStore(backend).signalStore.loadRetiredSenderKeyIds('state1'), [7])
	const store = new InMemorySignalStore()
	await store.saveRetiredSenderKeyIds('state1', Array(64).fill(7))
	assert.deepEqual(await store.loadRetiredSenderKeyIds('state1'), [7])
	await backend.set('default:retired-sender-key-ids:state2', JSON.stringify([1, 2, 3]))
	assert.deepEqual(await makeAuthStateFromStore(backend).signalStore.loadRetiredSenderKeyIds('state2'), [1, 2, 3])
})

// ---- HB-795 add. 22 ------------------------------------------------------------

test('HB-795 add. 22: duplicated history collections surface once per identity', () => {
	const conv = () => ({
		id: PEER,
		name: 'Peer',
		lidJid: '628111@lid',
		pnJid: PEER,
		messages: [
			{ message: { key: { remoteJid: PEER, id: 'H1', fromMe: false }, message: { conversation: 'hi' } } },
			{ message: { key: { remoteJid: PEER, id: 'H1', fromMe: false }, message: { conversation: 'hi' } } }
		]
	})
	const past = new Uint8Array([1, 2, 3])
	const out = processHistoryDocument({
		syncType: 3,
		conversations: [conv(), conv()],
		pastParticipants: [past, past, past],
		phoneNumberToLidMappings: [
			{ lidJid: '628111@lid', pnJid: PEER },
			{ lidJid: '628111@lid', pnJid: PEER }
		]
	})
	assert.equal(out.chats.length, 1)
	assert.equal(out.contacts.length, 1)
	assert.equal(out.messages.length, 1)
	assert.equal(out.pastParticipants.length, 1)
	assert.equal(out.lidPnMappings.length, 1)
	const push = processHistoryDocument({
		syncType: 4,
		conversations: [],
		pushnames: [
			{ id: PEER, pushname: 'Peer' },
			{ id: PEER, pushname: 'Peer' },
			{ id: '628333@s.whatsapp.net', pushname: 'Other' }
		]
	})
	assert.deepEqual(
		push.contacts.map((c) => c.id),
		[PEER, '628333@s.whatsapp.net']
	)
})

// ---- HB-795 add. 23 ------------------------------------------------------------

test('HB-795 add. 23: duplicated sticker-pack stickers and emojis encode once', () => {
	const sticker = { fileName: 'a.webp', emojis: ['x', 'x'] }
	const parsed = parseMessageProto(
		buildMessageProto({ stickerPack: { stickerPackId: 'p1', name: 'n', publisher: 'pub', stickers: [sticker, sticker] } })
	)
	assert.equal(parsed.content.stickerPack.stickers.length, 1)
	assert.deepEqual(parsed.content.stickerPack.stickers[0].emojis, ['x'])
})

test('HB-795 add. 23: duplicated carousel cards and album items count once', () => {
	const card = { bodyText: 'hi', buttons: [{ name: 'cta', paramsJson: '{"id":"a"}' }] }
	const parsed = parseMessageProto(buildMessageProto({ interactive: { cards: [card, card] } }))
	assert.equal(parsed.content.interactive.cards.length, 1)
	const bb = new ButtonBuilder()
	bb.setBody('hi')
	bb.setImage('https://x/y.jpg')
	bb.addReply('x', 'a')
	const builtCard = bb.toCard()
	const cb = new CarouselBuilder()
	cb.addCard([builtCard, builtCard])
	const built = parseMessageProto(buildMessageProto(cb.build().content))
	assert.equal(built.content.interactive.cards.length, 1)
	const img = { image: { url: 'https://x/y.jpg', mimetype: 'image/jpeg', fileSha256: new Uint8Array(32).fill(1) } }
	const album = parseMessageProto(buildMessageProto({ album: { items: [img, img] } }))
	assert.equal(album.content.album.expectedImageCount, 1)
})

// ---- HB-795 add. 24 ------------------------------------------------------------

test('HB-795 add. 24: the same start/dispose pair under two names is refused', async () => {
	let starts = 0
	let disposes = 0
	const start = async () => {
		starts += 1
	}
	const dispose = async () => {
		disposes += 1
	}
	const host = new ServiceHost()
	host.register({ name: 'a', start, dispose })
	assert.throws(() => host.register({ name: 'b', start, dispose }), hasCode('config/duplicate-service'))
	await host.startAll()
	await host.disposeAll()
	assert.equal(starts, 1)
	assert.equal(disposes, 1)
})

test('HB-795 add. 24: one keypair serving identity, noise and ephemeral roles is refused', () => {
	// HB-795 add. 43 (3.0.22): pairs must be genuine; one generated
	// pair per fill value, reused across roles where the test asks.
	const genuine = new Map()
	const pair = (fill) => {
		if (!genuine.has(fill)) {
			const { publicKey, privateKey } = generateKeyPairSync('x25519')
			genuine.set(fill, {
				public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
				private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
			})
		}
		return genuine.get(fill)
	}
	assert.throws(
		() =>
			normalizeCredentials({
				identityKey: pair(0x11),
				noiseKey: pair(0x11),
				registrationId: 7
			}),
		hasCode('session/bad-credentials')
	)
	assert.throws(
		() =>
			normalizeCredentials({
				identityKey: pair(0x11),
				noiseKey: pair(0x21),
				registrationId: 7,
				// fix1533: the ephemeral rides with its code so the
				// role-sharing refusal is the one that decides.
				pairingCode: 'ABCD1234',
				pairingEphemeralKeyPair: pair(0x11)
			}),
		hasCode('session/bad-credentials')
	)
	const ok = normalizeCredentials({ identityKey: pair(0x11), noiseKey: pair(0x21), registrationId: 7, pairingCode: 'ABCD1234', pairingEphemeralKeyPair: pair(0x31) })
	assert.equal(ok.registrationId, 7)
})

test('HB-795 add. 24: two version stores over one storage share one flight', async () => {
	let fetches = 0
	let writes = 0
	let stored
	const storage = {
		read: async () => stored,
		write: async (text) => {
			writes += 1
			stored = text
		}
	}
	const fetchLatest = async () => {
		fetches += 1
		await tick(10)
		return [2, 3000, 1999999999]
	}
	const a = createVersionStore({ storage, fetchLatest })
	const b = createVersionStore({ storage, fetchLatest })
	const [va, vb] = await Promise.all([a.resolve(), b.resolve()])
	assert.equal(fetches, 1)
	assert.equal(writes, 1)
	assert.deepEqual(va, [2, 3000, 1999999999])
	assert.deepEqual(vb, [2, 3000, 1999999999])
})

test('HB-795 add. 24: two watchdogs over one bus report one deaf episode', () => {
	const bus = new TypedBus()
	let reports = 0
	bus.on('session.watchdog', () => {
		reports += 1
	})
	let now = 1000000
	const mk = () => new SessionWatchdogService({ bus, quietAfterMs: 1000, now: () => now })
	const w1 = mk()
	const w2 = mk()
	now += 2000
	assert.equal(w1.checkNow(), true)
	assert.equal(w2.checkNow(), false)
	assert.equal(reports, 1)
	bus.dispose()
})

// ---- HB-795 add. 25 ------------------------------------------------------------

test('HB-795 add. 25: a duplicated signed pre-key candidate is loaded once', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const newIdentity = await donor.identityKeyPair()
	const newReg = await donor.registrationId()
	store.signedPreKeyIds = async () => Array(50).fill(1)
	let loads = 0
	const orig = store.loadSignedPreKey.bind(store)
	store.loadSignedPreKey = async (id) => {
		if (id === 1) {
			loads += 1
		}

		return orig(id)
	}
	await provider.reseedIdentity({ identity: newIdentity, registrationId: newReg })
	assert.equal(loads, 1)
})

// ---- HB-795 add. 26 ------------------------------------------------------------

test('HB-795 add. 26: a duplicated vote option reaches the transport and receipt once', async () => {
	let seen
	const receipt = await new NewsletterVotePoll(async (v) => {
		seen = v.options
		return { acknowledged: true }
	}).vote('123@newsletter', { serverId: 'm1', options: ['Yes', 'Yes', 'No'] })
	assert.deepEqual(seen, ['Yes', 'No'])
	assert.deepEqual(receipt.options, ['Yes', 'No'])
})

test('HB-795 add. 26: duplicated blocklist entries and approval requests surface once', async () => {
	const items = ['628111@s.whatsapp.net', '628111@s.whatsapp.net', '628222@s.whatsapp.net'].map((jid) => node('item', { jid }))
	const bus = new TypedBus()
	const emits = []
	bus.on('blocklist.set', (e) => emits.push(e))
	const blocklist = await new ContactsService(new FakePort(() => iq([node('list', {}, items)])), bus).fetchBlocklist()
	assert.deepEqual(blocklist, ['628111@s.whatsapp.net', '628222@s.whatsapp.net'])
	assert.deepEqual(emits.at(-1).blocklist, blocklist)
	const entries = [
		{ jid: '628111@s.whatsapp.net', t: '1' },
		{ jid: '628111@s.whatsapp.net', t: '1' },
		{ jid: '628222@s.whatsapp.net', t: '2' }
	].map((attrs) => node('membership_approval_request', attrs))
	const requests = await new CommunitiesService(
		new FakePort(() => iq([node('membership_approval_requests', {}, entries)]))
	).communityRequestParticipantsList('111@g.us')
	assert.equal(requests.length, 2)
	bus.dispose()
})

test('HB-795 add. 26: one bare participant answered in both address forms earns one outcome', async () => {
	const dualPort = () =>
		new FakePort(() =>
			iq([
				node('add', {}, [
					node('participant', { jid: '628111@s.whatsapp.net' }),
					node('participant', { jid: '628111@lid' })
				])
			])
		)
	const groupOut = await new GroupsService(dualPort()).participantsUpdate('111@g.us', ['628111'], 'add')
	assert.equal(groupOut.length, 1)
	const communityOut = await new CommunitiesService(dualPort()).communityParticipantsUpdate('111@g.us', ['628111'], 'add')
	assert.equal(communityOut.length, 1)
})

test('HB-795 add. 26: duplicated blocklist deltas and dirty marks in one stanza fire once', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const blocklistEmits = []
	bus.on('blocklist.update', (e) => blocklistEmits.push(e))
	const dirty = []
	const svc = new NotificationsService(port, bus, { onAppStateDirty: (c) => dirty.push(c) })
	svc.start()
	port.handler(
		node('notification', { from: 's.whatsapp.net', id: 'n1', type: 'account_sync' }, [
			node('blocklist', {}, [
				node('item', { jid: '628111@s.whatsapp.net', action: 'block' }),
				node('item', { jid: '628111@s.whatsapp.net', action: 'block' })
			]),
			node('collection', { type: 'dirty', name: 'regular_low' }),
			node('collection', { type: 'dirty', name: 'regular_low' })
		])
	)
	await tick(10)
	assert.equal(blocklistEmits.length, 1)
	assert.deepEqual(dirty, ['regular_low'])
	svc.dispose()
	bus.dispose()
})

test('HB-795 add. 26: onWhatsApp queries a duplicated number once', async () => {
	const users = ['628111@s.whatsapp.net', '628222@s.whatsapp.net'].map((jid) =>
		node('user', { jid }, [node('contact', { type: 'in' }, `+${jid.split('@')[0]}`)])
	)
	const port = new FakePort(() => iq([node('usync', {}, [node('list', {}, users)])]))
	const results = await new ContactsService(port).onWhatsApp(['628111', '628111', '628222'])
	const wireUsers = port.queries[0].content[0].content[1].content
	assert.equal(wireUsers.length, 2)
	assert.equal(results.length, 2)
})
