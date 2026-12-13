// Fix batch R2 (Wave 2) — D-item adoptions:
// - D-1501-A: sendForwardChannel — the channel-forward attribution is
//   validated, defaulted (serverMessageId 1, forwardingScore 1) and
//   merged into the content's context by buildForwardChannelContent;
//   NewsletterService.sendForwardChannel delegates to an injected send
//   port. The attribution's context field number is recorded nowhere,
//   so the byte builder refuses it by name (PARTIAL, catalog D-1501-A).
// - D-1504-A: newsletterJidFromInvite resolves a channel invite link
//   or bare code to the channel JID via the invite-keyed Mex metadata
//   query (data path xwa2_newsletter_metadata, key type INVITE).
// - D-1505-A: a view_once_unavailable_fanout notification surfaces the
//   'messages.view-once-unavailable' event; the resend ask (retry
//   receipt) happens only with the opt-in viewOnceResend option.
// - D-1506-A: the media spoiler flag (recorded as contextInfo
//   .isSpoiler) — object-level mark via withMediaSpoiler, reported by
//   inspectMediaDownload; byte encoding refuses by name (PARTIAL).
// - D-1506-B: getMediaType / inspectMediaDownload recognise
//   instantImageMessage (-> image) and instantVideoMessage (-> gif
//   when gifPlayback, else video).
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing, mediaSpoilerOf, withMediaSpoiler } from '../dist/esm/services/content.js'
import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import {
	NewsletterService,
	buildForwardChannelContent,
	extractNewsletterInviteCode,
	normalizeForwardedNewsletterInfo
} from '../dist/esm/services/newsletter.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const isCode = (code) => (err) => err?.code === code

const CHANNEL = '120363000@newsletter'
const KEY = new Uint8Array(32).fill(7)
const SHA = new Uint8Array(32).fill(9)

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
			// HB-789 add. 3: the constructor now requires the full
			// receive surface too; complete the stub (unused here).
			async decryptFromPeer() {
				throw new Error('signal is not used by these tests')
			},
			async decryptFromGroup() {
				throw new Error('signal is not used by these tests')
			},
			async processGroupDistribution() {},
			async resetPeer() {},
			async ownPreKeyBundle() {
				const pub = (fill) => {
					const out = new Uint8Array(33)
					out[0] = 5
					out.fill(fill, 1)
					return out
				}

				return {
					signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
					preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
				}
			},
			async identityKeyPair() {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(12, 1)
				return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
			},
			async registrationId() {
				return 4242
			}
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
		return undefined
	}
}

// ---- D-1501-A: channel forward ------------------------------------------------

test('D-1501-A: buildForwardChannelContent merges the attribution with recorded defaults', () => {
	const merged = buildForwardChannelContent(
		{ extendedText: { text: 'halo' } },
		{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' }
	)
	assert.deepEqual(merged, {
		extendedText: {
			text: 'halo',
			forwardedNewsletter: { newsletterJid: CHANNEL, newsletterName: 'Kanal Uji', serverMessageId: 1, forwardingScore: 1 }
		}
	})
})

test('D-1501-A: normalisation rejects a non-channel JID and an empty name', () => {
	assert.throws(
		() => normalizeForwardedNewsletterInfo({ newsletterJid: '628111@s.whatsapp.net', newsletterName: 'X' }),
		isCode('service/invalid-request')
	)
	assert.throws(() => normalizeForwardedNewsletterInfo({ newsletterJid: CHANNEL, newsletterName: '' }), isCode('service/invalid-request'))
})

test('D-1501-A: content without a contextual object cannot carry the attribution', () => {
	assert.throws(
		() => buildForwardChannelContent({ text: 'plain' }, { newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' }),
		isCode('service/invalid-request')
	)
})

test('D-1501-A: sendForwardChannel delegates the merged content to the send port', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	const calls = []
	const sender = {
		send: async (jid, content) => {
			calls.push({ jid, content })
			return { id: 'SENT1' }
		}
	}
	const result = await newsletter.sendForwardChannel(
		CHANNEL,
		{ extendedText: { text: 'halo' } },
		{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji', serverMessageId: 42 },
		sender
	)
	assert.deepEqual(result, { id: 'SENT1' })
	assert.equal(calls.length, 1)
	assert.equal(calls[0].jid, CHANNEL)
	assert.equal(calls[0].content.extendedText.forwardedNewsletter.serverMessageId, 42)
})

test('D-1501-A: sendForwardChannel without a port refuses, and a failing port is wrapped', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	await assert.rejects(
		newsletter.sendForwardChannel(CHANNEL, { extendedText: { text: 'halo' } }, { newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' }),
		isCode('service/send-forward-no-transport')
	)
	await assert.rejects(
		newsletter.sendForwardChannel(
			CHANNEL,
			{ extendedText: { text: 'halo' } },
			{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' },
			{
				send: async () => {
					throw new Error('port down')
				}
			}
		),
		isCode('service/send-forward-failed')
	)
	await assert.rejects(
		newsletter.sendForwardChannel(
			'628111@s.whatsapp.net',
			{ extendedText: { text: 'halo' } },
			{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' },
			{ send: async () => ({}) }
		),
		isCode('service/invalid-request')
	)
})

test('D-1501-A: the byte builder refuses the attribution by name instead of dropping it (PARTIAL)', () => {
	const merged = buildForwardChannelContent(
		{ extendedText: { text: 'halo' } },
		{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' }
	)
	assert.throws(() => buildMessageProto(merged), isCode('content/forwarded-newsletter-wire-unrecorded'))
	assert.throws(() => buildOutgoing(merged), isCode('content/forwarded-newsletter-wire-unrecorded'))
})

// ---- D-1504-A: invite resolution ----------------------------------------------

test('D-1504-A: invite codes extract from links and bare codes, and refuse junk', () => {
	assert.equal(extractNewsletterInviteCode('https://whatsapp.com/channel/AbC123xYz'), 'AbC123xYz')
	assert.equal(extractNewsletterInviteCode('AbC123xYz'), 'AbC123xYz')
	assert.throws(() => extractNewsletterInviteCode('https://whatsapp.com/channel/'), isCode('service/invalid-request'))
	assert.throws(() => extractNewsletterInviteCode('not a code!'), isCode('service/invalid-request'))
	assert.throws(() => extractNewsletterInviteCode(''), isCode('service/invalid-request'))
})

test('D-1504-A: newsletterJidFromInvite issues the invite-keyed Mex query and returns the JID', async () => {
	const port = new FakePort()
	let seenVariables
	port.responder = (queryNode) => {
		const queryChild = queryNode.content[0]
		assert.equal(queryChild.attrs.query_id, '6563316087068696')
		seenVariables = JSON.parse(Buffer.from(queryChild.content).toString('utf-8')).variables
		return iqResult([
			node('result', {}, JSON.stringify({ data: { xwa2_newsletter_metadata: { id: CHANNEL, name: 'Kanal Uji' } } }))
		])
	}
	const newsletter = new NewsletterService(port)
	const jid = await newsletter.newsletterJidFromInvite('https://whatsapp.com/channel/AbC123xYz')
	assert.equal(jid, CHANNEL)
	assert.deepEqual(seenVariables, { input: { key: 'AbC123xYz', type: 'INVITE' } })
})

// ---- D-1505-A: view-once unavailable notice ------------------------------------

const makeMessages = (options = {}) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('messages.view-once-unavailable', (payload) => events.push(payload))
	const service = new MessagesService(port, bus, { sleep: async () => {}, ...options })
	service.start()
	return { port, bus, events, service }
}

const NOTICE = node('notification', {
	type: 'view_once_unavailable_fanout',
	from: '628111@s.whatsapp.net',
	id: 'MSG1',
	t: '1730000000'
})

test('D-1505-A: the fanout notice surfaces the event and sends nothing by default', () => {
	const { port, events, service } = makeMessages()
	port.inject(NOTICE)
	assert.deepEqual(events, [{ key: { chatId: '628111@s.whatsapp.net', id: 'MSG1' }, timestamp: 1730000000 }])
	assert.equal(port.sent.length, 0)
	service.dispose()
})

test('D-1505-A: viewOnceResend opt-in asks for a re-send via a retry receipt', () => {
	const { port, events, service } = makeMessages({ viewOnceResend: true })
	port.inject(NOTICE)
	assert.equal(events.length, 1)
	assert.deepEqual(port.sent, [{ tag: 'receipt', attrs: { id: 'MSG1', to: '628111@s.whatsapp.net', type: 'retry' } }])
	service.dispose()
})

test('D-1505-A: other notices and malformed fanout notices are ignored; dispose detaches', () => {
	const { port, events, service } = makeMessages({ viewOnceResend: true })
	port.inject(node('notification', { type: 'w:gp2', from: '628111@s.whatsapp.net', id: 'X1' }))
	port.inject(node('notification', { type: 'view_once_unavailable_fanout', from: '628111@s.whatsapp.net' }))
	assert.equal(events.length, 0)
	assert.equal(port.sent.length, 0)
	service.dispose()
	port.inject(NOTICE)
	assert.equal(events.length, 0)
})

// ---- D-1506-A: media spoiler flag ----------------------------------------------

const imageContent = () => ({
	image: { url: 'https://mmg.whatsapp.net/x', mimetype: 'image/jpeg', fileSha256: SHA, mediaKey: KEY, directPath: '/x' }
})

test('D-1506-A: withMediaSpoiler marks media content and only media content', () => {
	const marked = withMediaSpoiler(imageContent())
	assert.equal(mediaSpoilerOf(marked), true)
	assert.equal(mediaSpoilerOf(imageContent()), false)
	assert.throws(() => withMediaSpoiler({ text: 'plain' }), isCode('content/not-media'))
	assert.equal(mediaSpoilerOf({ text: 'plain' }), false)
})

test('D-1506-A: the byte builder refuses a spoiler-marked media by name; a non-boolean flag is rejected (PARTIAL)', () => {
	const marked = withMediaSpoiler(imageContent())
	assert.throws(() => buildMessageProto(marked), isCode('content/spoiler-wire-unrecorded'))
	const malformed = imageContent()
	malformed.image.spoiler = 'yes'
	assert.throws(() => buildMessageProto(malformed), isCode('content/invalid-spoiler'))
})

test('D-1506-A: inspection reports the recorded context spoiler flag from raw records', () => {
	// The ready verdict requires the media hash beside the
	// key and locator (fix321 media-inspect envelope rules).
	const spoiled = inspectMediaDownload({
		imageMessage: { mediaKey: KEY, directPath: '/x', fileSha256: SHA, contextInfo: { isSpoiler: true } }
	})
	assert.equal(spoiled.status, 'ready')
	assert.equal(spoiled.spoiler, true)
	const plain = inspectMediaDownload({ imageMessage: { mediaKey: KEY, directPath: '/x', fileSha256: SHA } })
	assert.equal(plain.spoiler, false)
})

// ---- D-1506-B: instant media classification -------------------------------------

test('D-1506-B: getMediaType recognises the instant media keys', () => {
	assert.equal(getMediaType({ instantImageMessage: {} }), 'image')
	assert.equal(getMediaType({ instantVideoMessage: {} }), 'video')
	assert.equal(getMediaType({ instantVideoMessage: { gifPlayback: true } }), 'gif')
	assert.equal(getMediaType({ instantVideoMessage: { gifPlayback: false } }), 'video')
	assert.equal(getMediaType({ viewOnceMessage: { message: { instantImageMessage: {} } } }), 'image')
	assert.equal(getMediaType({ imageMessage: {} }), 'image')
	assert.equal(getMediaType({ conversation: 'hi' }), undefined)
	assert.equal(getMediaType(null), undefined)
	assert.equal(getMediaType('instantImageMessage'), undefined)
})

test('D-1506-B: download inspection classifies instant media like their plain kinds', () => {
	const image = inspectMediaDownload({ instantImageMessage: { mediaKey: KEY, directPath: '/i', fileSha256: SHA } })
	assert.equal(image.status, 'ready')
	assert.equal(image.mediaType, 'image')
	const gif = inspectMediaDownload({ instantVideoMessage: { mediaKey: KEY, directPath: '/v', fileSha256: SHA, gifPlayback: true } })
	assert.equal(gif.status, 'ready')
	assert.equal(gif.mediaType, 'gif')
	const video = inspectMediaDownload({ instantVideoMessage: { mediaKey: KEY, directPath: '/v', fileSha256: SHA } })
	assert.equal(video.mediaType, 'video')
})
