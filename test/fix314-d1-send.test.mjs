// fix314-d1-send.test.mjs — Batch D1 (3.0.14) regression tests for
// the send-path batch:
// - HB-960 add. 2: send() validates mentionFormat and the boolean
//   ephemeral / aiLabel / secureMetaServiceLabel options up front.
// - HB-973 add. 2: a chatTheme customImage wallpaper passes the
//   keyless non-plaintext media gate.
// - HB-973 add. 3: channel status posting (service + factory
//   sends) runs the same media gate as send().
// - HB-973 add. 4: the media gate recurses into forward content.
// - HB-999: countScheduledMedia recurses into forward content.
// - HB-993: a refused ScheduledMessageRegistry.add() leaves no
//   ghost chat; automatic ids skip manual ids.
// - HB-1002: legacy buttons/list conversion keeps groupStatus /
//   spoiler so the encoder refuses them by name.
// - HB-518 add. 2: groupMembers naming only ourselves is refused
//   when no sender-key holder exists.
// - HB-1003: CarouselBuilder.addCard validates deferred + imageUrl.
// - HB-632 add. 3: onPlaceholderResend skips null entries instead
//   of aborting the batch with a raw TypeError.
// - HB-977 add. 1: the own-status check ignores the device part.
//
// Fully offline: fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ButtonBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { convertLegacyInteractive } from '../dist/esm/services/native-flow.js'
import { ChannelStatusService, makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'
import { ScheduledMessageRegistry, countScheduledMedia, encodeScheduledMessage } from '../dist/esm/services/scheduled.js'
import { buildStatusReactionPlan, buildStatusViewReceiptNode } from '../dist/esm/services/status-interactions.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const NEWSLETTER = '120363001@newsletter'
const KEY = new Uint8Array(32).fill(9)
const instantSleep = async () => {}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => { set.delete(handler) } // fix1992: void ack; delete() boolean is a refused primitive ack
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}
}

class StubSignal {
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		throw new Error('not used by these tests')
	}

	async processGroupDistribution() {}

	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		throw new Error('not used by these tests')
	}

	// Receive-side methods: required at construction since
	// HB-789 addendum 3 (batch C2).
	async decryptFromPeer() {
		throw new Error('not used by these tests')
	}

	async resetPeer() {}

	async identityKeyPair() {
		throw new Error('not used by these tests')
	}

	async registrationId() {
		return 4242
	}
}

const makeService = () => {
	const port = new FakePort(new StubSignal(), A_JID)
	const service = new MessagesService(port, new TypedBus(), { sleep: instantSleep })
	service.start()
	return { port, service }
}

const keylessImage = () => ({
	image: {
		url: 'https://mmg.whatsapp.net/mms/image/x',
		mimetype: 'image/jpeg',
		fileSha256: new Uint8Array(32).fill(5),
		fileEncSha256: new Uint8Array(32).fill(6)
	}
})

const keyedImage = () => ({ image: { ...keylessImage().image, mediaKey: KEY } })

// ---- HB-960 addendum 2 ---------------------------------------------------------

test('HB-960 add. 2: send() refuses a non-boolean ephemeral / aiLabel / secureMetaServiceLabel and an invalid mentionFormat up front', async () => {
	const { port, service } = makeService()
	for (const opts of [{ ephemeral: 'yes' }, { aiLabel: 'yes' }, { secureMetaServiceLabel: 1 }, { mentionFormat: 'LID' }]) {
		await assert.rejects(() => service.send(B_JID, { text: 'halo' }, opts), hasCode('messages/invalid-input'))
	}

	assert.equal(port.messages().length, 0, 'no frame left for any refused option')
	assert.equal(service.deadLetters().length, 0, 'no dead letter recorded')
	service.dispose()
})

test('HB-960 add. 2 control: send() accepts boolean options and a recorded mentionFormat', async () => {
	const { port, service } = makeService()
	await service.send(B_JID, { text: 'halo' }, { ephemeral: true, aiLabel: false, mentionFormat: 'keep' })
	assert.equal(port.messages().length, 1)
	service.dispose()
})

// ---- HB-973 addendum 2 ---------------------------------------------------------

const chatTheme = (wallpaper) => ({ chatTheme: { wallpaper: { kind: 'customImage', directPath: '/wallpaper/x', ...wallpaper } } })

test('HB-973 add. 2: send() refuses a keyless non-plaintext chatTheme customImage wallpaper', async () => {
	const { port, service } = makeService()
	await assert.rejects(
		() => service.send(B_JID, chatTheme({ fileSha256: new Uint8Array(32).fill(5), fileEncSha256: new Uint8Array(32).fill(6) })),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.messages().length, 0)
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

test('HB-973 add. 2 control: send() accepts a keyed or plaintext-pair chatTheme customImage wallpaper', async () => {
	const { port, service } = makeService()
	await service.send(B_JID, chatTheme({ mediaKey: KEY }))
	const hash = new Uint8Array(32).fill(5)
	await service.send(B_JID, chatTheme({ fileSha256: hash, fileEncSha256: hash }))
	assert.equal(port.messages().length, 2)
	service.dispose()
})

// ---- HB-973 addendum 3 ---------------------------------------------------------

test('HB-973 add. 3: channel status posting refuses keyless non-plaintext media on every send surface', async () => {
	const sent = []
	const port = {
		sendNode: (node) => { sent.push(node) }, // fix2017: void ack; push() number is a refused primitive ack
		query: async () => {
			throw new Error('query is not used by these tests')
		}
	}
	const service = new ChannelStatusService(port, async () => ({ id: NEWSLETTER, viewerRole: 'OWNER' }))
	await assert.rejects(
		() => service.postStatus({ jid: NEWSLETTER, content: keylessImage(), type: 'image' }),
		hasCode('messages/invalid-input')
	)
	const sender = makeNewsletterStatusSender(port)
	// HB-676 addendum 83: the factory sends are async (the sendNode
	// handoff is awaited), so the media-gate refusal rejects.
	await assert.rejects(() => sender.sendStatus({ jid: NEWSLETTER, content: keylessImage() }), hasCode('messages/invalid-input'))
	await assert.rejects(
		() => sender.publishChannelStatus({ jid: NEWSLETTER, id: 'S1', content: keylessImage(), type: 'image' }),
		hasCode('messages/invalid-input')
	)
	assert.equal(sent.length, 0, 'no status frame left')
})

test('HB-973 add. 3 control: channel status posting accepts keyed media', async () => {
	const sent = []
	const port = {
		sendNode: (node) => { sent.push(node) }, // fix2017: void ack; push() number is a refused primitive ack
		query: async () => {
			throw new Error('query is not used by these tests')
		}
	}
	const service = new ChannelStatusService(port, async () => ({ id: NEWSLETTER, viewerRole: 'ADMIN' }))
	await service.postStatus({ jid: NEWSLETTER, content: keyedImage(), type: 'image' })
	const sender = makeNewsletterStatusSender(port)
	sender.sendStatus({ jid: NEWSLETTER, content: keyedImage() })
	sender.publishChannelStatus({ jid: NEWSLETTER, id: 'S2', content: keyedImage(), type: 'image' })
	assert.equal(sent.length, 3)
})

// ---- HB-973 addendum 4 ---------------------------------------------------------

test('HB-973 add. 4: send() refuses keyless non-plaintext media inside a forward, however deeply nested', async () => {
	const { port, service } = makeService()
	const keylessHalf = {
		url: 'https://mmg.whatsapp.net/mms/image/s',
		mimetype: 'image/webp',
		fileSha256: new Uint8Array(32).fill(5),
		fileEncSha256: new Uint8Array(32).fill(6)
	}
	const cases = [
		{ forward: { content: keylessImage() } },
		{ forward: { content: { forward: { content: keylessImage() } } } },
		{
			forward: {
				content: {
					stickerAudio: {
						sticker: keylessHalf,
						audio: { ...keylessHalf, mimetype: 'audio/ogg; codecs=opus', mediaKey: KEY },
						soundSha256: 'a'.repeat(64)
					}
				}
			}
		}
	]
	for (const content of cases) {
		await assert.rejects(() => service.send(B_JID, content), hasCode('messages/invalid-input'))
	}

	assert.equal(port.messages().length, 0)
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

test('HB-973 add. 4 control: send() accepts a forward carrying keyed media', async () => {
	const { port, service } = makeService()
	await service.send(B_JID, { forward: { content: keyedImage() } })
	assert.equal(port.messages().length, 1)
	service.dispose()
})

// ---- HB-999 --------------------------------------------------------------------

test('HB-999: countScheduledMedia counts media inside a forward and the cap refuses a forwarded album', () => {
	const album5 = { album: { items: [1, 2, 3, 4, 5].map(() => keyedImage()) } }
	assert.equal(countScheduledMedia(album5), 5)
	assert.equal(countScheduledMedia({ forward: { content: album5 } }), 5)
	assert.equal(countScheduledMedia({ forward: { content: { forward: { content: keyedImage() } } } }), 1)
	const now = 1_700_000_000
	assert.throws(
		() =>
			encodeScheduledMessage(
				{ chatId: B_JID, content: { forward: { content: album5 } }, sendAtSeconds: now + 3600, nowSeconds: now },
				KEY
			),
		hasCode('scheduled/too-many-media')
	)
})

test('HB-999 control: a forwarded single media still encodes as a scheduled message', () => {
	const now = 1_700_000_000
	const envelope = encodeScheduledMessage(
		{ chatId: B_JID, content: { forward: { content: keyedImage() } }, sendAtSeconds: now + 3600, nowSeconds: now },
		KEY
	)
	assert.ok(envelope.bytes.length > 0)
})

// ---- HB-993 --------------------------------------------------------------------

test('HB-993: refused registry adds leave no ghost chats consuming the registry quota', () => {
	const registry = new ScheduledMessageRegistry()
	const now = 1_700_000_000
	for (let index = 0; index < 1000; index += 1) {
		assert.throws(
			() =>
				registry.add(
					{ chatId: `628${100000 + index}@s.whatsapp.net`, content: { text: 'nanti' }, sendAtSeconds: now, nowSeconds: now },
					KEY
				),
			hasCode('scheduled/invalid-window')
		)
	}

	const entry = registry.add({ chatId: B_JID, content: { text: 'nanti' }, sendAtSeconds: now + 3600, nowSeconds: now }, KEY)
	assert.equal(entry.id, 'sched-1')
	assert.equal(registry.count(B_JID), 1)
	registry.dispose()
})

test('HB-993: an automatic scheduled id skips a manually registered id in the same chat', () => {
	const registry = new ScheduledMessageRegistry()
	const now = 1_700_000_000
	const manual = registry.add(
		{ chatId: B_JID, id: 'sched-1', content: { text: 'manual' }, sendAtSeconds: now + 3600, nowSeconds: now },
		KEY
	)
	assert.equal(manual.id, 'sched-1')
	const automatic = registry.add({ chatId: B_JID, content: { text: 'otomatis' }, sendAtSeconds: now + 3600, nowSeconds: now }, KEY)
	assert.equal(automatic.id, 'sched-2')
	assert.equal(registry.count(B_JID), 2)
	registry.dispose()
})

// ---- HB-1002 -------------------------------------------------------------------

test('HB-1002: legacy conversion keeps groupStatus / spoiler so the send path refuses them by name (group status to a user target is inapplicable since HB-975 add. 87 recorded its wire)', async () => {
	const buttons = { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }], groupStatus: true } }
	assert.equal(convertLegacyInteractive(buttons).interactive.groupStatus, true)
	const list = {
		list: { title: 'menu', buttonText: 'buka', sections: [{ rows: [{ title: 'satu', rowId: 'r1' }] }], spoiler: true }
	}
	assert.equal(convertLegacyInteractive(list).interactive.spoiler, true)

	const { port, service } = makeService()
	await assert.rejects(() => service.send(B_JID, buttons), hasCode('messages/invalid-input'))
	await assert.rejects(
		() => service.send(B_JID, { buttons: { ...buttons.buttons, groupStatus: undefined, spoiler: true } }),
		hasCode('content/spoiler-wire-unrecorded')
	)
	await assert.rejects(() => service.send(B_JID, { list: { ...list.list, spoiler: undefined, groupStatus: true } }), hasCode('messages/invalid-input'))
	assert.equal(port.messages().length, 0, 'no converted frame left')
	service.dispose()
})

// ---- HB-518 addendum 2 ---------------------------------------------------------

test('HB-518 add. 2: a group send whose groupMembers name only ourselves is refused with no frame committed', async () => {
	const { port, service } = makeService()
	await assert.rejects(
		() => service.send(GROUP, { text: 'grup' }, { groupMembers: [A_JID] }),
		hasCode('messages/group-members-required')
	)
	assert.equal(port.messages().length, 0, 'no group ciphertext left')
	service.dispose()
})

test('HB-518 add. 2 control: a group send naming ourselves plus a peer still lands', async () => {
	const { port, service } = makeService()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [A_JID, B_JID] })
	assert.equal(port.messages().filter((node) => node.attrs.to === GROUP).length, 1)
	service.dispose()
})

// ---- HB-1003 -------------------------------------------------------------------

test('HB-1003: CarouselBuilder.addCard refuses a forged card without deferred and a non-string imageUrl', () => {
	const carousel = new CarouselBuilder()
	assert.throws(
		() => carousel.addCard([{ content: { bodyText: 'kartu' }, imageUrl: 'https://example.test/x.jpg' }]),
		hasCode('content/builder-invalid-input')
	)
	assert.throws(
		() => carousel.addCard([{ content: { bodyText: 'kartu' }, deferred: [], imageUrl: 12345 }]),
		hasCode('content/builder-invalid-input')
	)
	assert.throws(
		() => carousel.addCard([{ content: { bodyText: 'kartu' }, deferred: [], imageUrl: 'bukan-url' }]),
		hasCode('content/builder-invalid-input')
	)
})

test('HB-1003 control: a real ButtonBuilder card still builds a carousel', () => {
	const card = new ButtonBuilder().setBody('kartu').setImage('https://example.test/x.jpg').addReply('Ya', 'y1').toCard()
	const built = new CarouselBuilder().setBody('geser').addCard([card]).build()
	assert.ok(built.content.interactive.cards.length === 1)
})

// ---- HB-632 addendum 3 ---------------------------------------------------------

test('HB-632 add. 3: onPlaceholderResend skips null entries and still remembers the rest of the batch', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	assert.equal(downloader.onPlaceholderResend(null), 0)
	const good = {
		id: 'm1',
		chatId: 'c1',
		from: B_JID,
		fromMe: false,
		timestamp: 1700000000,
		content: { image: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/dl/x', viewOnce: true } }
	}
	assert.equal(downloader.onPlaceholderResend([null, good]), 1)
	assert.ok(downloader.recentMessages.get('c1', 'm1') !== undefined)
})

test('HB-632 add. 3 control: a record without identity is skipped per entry, never aborting the batch (add. 4)', () => {
	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]))
	// HB-632 add. 4: entries are isolated — an identity-less
	// record is skipped and the batch returns the count
	// actually remembered instead of throwing.
	assert.equal(downloader.onPlaceholderResend({ content: {} }), 0)
	assert.equal(downloader.recentMessages.size, 0)
	const good = {
		id: 'm2',
		chatId: 'c1',
		from: B_JID,
		fromMe: false,
		timestamp: 1700000000,
		content: { image: { mediaKey: KEY, url: 'https://mmg.whatsapp.net/dl/x', viewOnce: true } }
	}
	assert.equal(downloader.onPlaceholderResend([{ content: {} }, good]), 1, 'the good entry behind the identity-less one is still remembered')
	assert.ok(downloader.recentMessages.get('c1', 'm2') !== undefined)
})

// ---- HB-977 addendum 1 ---------------------------------------------------------

test('HB-977 add. 1: the own-status check refuses the device form of the author in view and react', () => {
	const author = B_JID
	const ownDevice = '628222:5@s.whatsapp.net'
	assert.throws(() => buildStatusViewReceiptNode({ id: 'S1', author, own: ownDevice }), hasCode('status-interactions/own-status'))
	assert.throws(
		() => buildStatusViewReceiptNode({ id: 'S1', author: ownDevice, own: author }),
		hasCode('status-interactions/own-status')
	)
	assert.throws(() => buildStatusReactionPlan({ id: 'S1', author, own: ownDevice, reaction: 'x' }), hasCode('status-interactions/own-status'))
})

test('HB-977 add. 1 control: another person in device form still views and reacts', () => {
	const node = buildStatusViewReceiptNode({ id: 'S1', author: B_JID, own: '628111:2@s.whatsapp.net' })
	assert.equal(node.attrs.participant, B_JID)
	const plan = buildStatusReactionPlan({ id: 'S1', author: B_JID, own: A_JID, reaction: 'x' })
	assert.deepEqual(plan.statusJidList, [B_JID, A_JID])
})
