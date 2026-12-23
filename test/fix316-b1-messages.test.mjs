// fix316-b1-messages.test.mjs — HB-1018 add. 5/6, HB-698 add. 22/23,
// HB-1022, HB-1004 add. 54/55 regression tests (run-2567/2568 facets).
//
// Whitespace-only proto context/key parts, builder labels/ids and
// relay text passed length-only guards as ghost values; a mentions
// getter could change between validation and the spread; counts past
// the safe-integer bound leaked a session-class error or encoded
// float-rounded; build results aliased caller/sender-mutable objects;
// and dispose landing during the encrypted-edit store lookup, the
// sendOnce duplicate check, bundle processing or corrupt-peer reset
// still emitted/encrypted for the dead or stale generation.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { ButtonBuilder, ButtonV2Builder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import {
	buildLocationButtonCard,
	buildStickerReaction,
	buildViewOnceText,
	sendLocationButtonCard,
	sendStickerReaction
} from '../dist/esm/services/relay-extras.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const throwsCode = (fn, code) =>
	assert.throws(fn, (err) => err.code === code, `expected ${code}`)

const makeHarness = (options = {}, signalOverrides = {}) => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.upsert', 'messages.update', 'messages.decrypt-failure']) {
		bus.on(name, (p) => events.push(`${name}:${p.code ?? p.message?.id ?? ''}`))
	}
	const sent = []
	const state = { encryptPeers: [], resetCalls: 0 }
	const signal = {
		encryptForPeer: async (peer) => {
			state.encryptPeers.push(peer)
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => ({ kind: 'skmsg', body: new Uint8Array([1]) }),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		resetPeer: async () => {
			state.resetCalls += 1
		},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => {
			throw new Error('unused')
		},
		identityKeyPair: async () => {
			throw new Error('unused')
		},
		registrationId: async () => 1,
		...signalOverrides
	}
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		creds: () => ({ me: { id: ME } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, ...options })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	return { svc, events, sent, state, inject }
}
const enc = (attrs) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9]) }]
})

test('HB-1018 add. 5: whitespace proto mentions/quoted/message-key are refused', () => {
	throwsCode(() => buildMessageProto({ extendedText: { text: 'halo', mentions: [' '] } }), 'content/invalid-mentions')
	throwsCode(
		() => buildMessageProto({ extendedText: { text: 'halo', mentions: [' @s.whatsapp.net'] } }),
		'content/invalid-mentions'
	)
	throwsCode(
		() => buildMessageProto({ extendedText: { text: 'halo', quoted: { id: ' ', chat: ' \n', sender: ' @lid' } } }),
		'content/invalid-quote-key'
	)
	throwsCode(
		() => buildMessageProto({ delete: { key: { chat: ' ', id: ' \n', participant: ' @lid' } } }),
		'content/invalid-message-key'
	)
	throwsCode(
		() => buildMessageProto({ delete: { key: { chat: PEER, id: 'ABC', participant: ' ' } } }),
		'content/invalid-message-key'
	)
	// Controls: empty was already refused; a normal key still builds.
	throwsCode(() => buildMessageProto({ extendedText: { text: 'halo', mentions: [''] } }), 'content/invalid-mentions')
	const bytes = buildMessageProto({
		extendedText: { text: 'halo dunia', mentions: [PEER], quoted: { id: 'ABC', chat: PEER, sender: PEER } }
	})
	assert.ok(bytes.length > 0)
})

test('HB-1018 add. 5: whitespace own-echo recipient falls back instead of a ghost chat', async () => {
	for (const [recipient, expectedChat] of [
		[' @s.whatsapp.net', ME],
		[' ', ME],
		[PEER, PEER]
	]) {
		const upserts = []
		const h = makeHarness({
			store: {
				get: () => undefined,
				getInbound: () => undefined,
				upsert: (chat, message) => { upserts.push(`${chat}/${message.fromMe}`) } // fix1980: void ack (push number is a refused primitive ack)
			}
		})
		h.inject(enc({ from: ME, id: 'ECHO1', recipient }))
		await sleep(30)
		assert.deepEqual(upserts, [`${expectedChat}/true`], `recipient ${JSON.stringify(recipient)}`)
		h.svc.dispose()
	}
})

test('HB-698 add. 22: dispose during encrypted-edit lookup stops emit and content hook', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((resolve) => {
			release = resolve
		})
		let hookCalls = 0
		const editProto = buildMessageProto({
			secretEncryptedMessage: {
				targetMessageKey: { chat: PEER, id: 'ORIG1' },
				encPayload: new Uint8Array([1, 2, 3]),
				encIv: new Uint8Array(12).fill(1),
				secretEncType: 2
			}
		})
		// HB-910 addendum 3: a peer editor's original is looked
		// up through getInbound — gate both lookup surfaces.
		const store = { get: () => gate.then(() => undefined), getInbound: () => gate.then(() => undefined), upsert: () => {} }
		const h = makeHarness({ store }, { decryptFromPeer: async () => editProto })
		h.svc.onContent = () => {
			hookCalls += 1
		}
		h.inject(enc({ from: PEER, id: disposeMid ? 'E1' : 'E0' }))
		await sleep(25)
		if (disposeMid) {
			h.svc.dispose()
		}
		release()
		await sleep(30)
		if (disposeMid) {
			assert.equal(h.events.some((entry) => entry.startsWith('messages.decrypt-failure')), false)
			assert.equal(hookCalls, 0)
		} else {
			assert.equal(h.events.some((entry) => entry.startsWith('messages.decrypt-failure')), true)
			assert.equal(hookCalls, 1)
		}
		h.svc.dispose()
	}
})

test('HB-1022: counts past the safe-integer bound are refused at the content boundary', () => {
	throwsCode(() => buildMessageProto({ forward: { content: { text: 'halo' }, score: 1e20 } }), 'content/invalid-number')
	throwsCode(() => buildMessageProto({ event: { name: 'x', startTime: 9e18 } }), 'content/invalid-number')
	throwsCode(() => buildMessageProto({ event: { name: 'x', startTime: 1e20 } }), 'content/invalid-number')
	throwsCode(() => buildMessageProto({ forward: { content: { text: 'halo' }, score: -1 } }), 'content/invalid-number')
	assert.ok(buildMessageProto({ forward: { content: { text: 'halo' }, score: 5 } }).length > 0)
})

test('HB-1004 add. 54: mentions elements are snapshotted at validation, read once', () => {
	for (const second of [' ', 42]) {
		let reads = 0
		const mentions = []
		Object.defineProperty(mentions, '0', {
			enumerable: true,
			get: () => {
				reads += 1
				return reads === 1 ? PEER : second
			}
		})
		mentions.length = 1
		const parsed = parseMessageProto(buildMessageProto({ extendedText: { text: 'halo', mentions } }))
		assert.equal(reads, 1)
		assert.deepEqual(parsed.content.extendedText.mentions, [PEER])
	}
})

test('HB-1018 add. 6: whitespace builder label/id/code and relay text are refused', async () => {
	throwsCode(() => new ButtonBuilder().setBody('hi').addReply(' ', 'ok'), 'content/builder-invalid-input')
	throwsCode(() => new ButtonBuilder().setBody('hi').addReply('OK', ' \n'), 'content/builder-invalid-input')
	throwsCode(() => new ButtonBuilder().setBody('hi').addCopy('OK', ' '), 'content/builder-invalid-input')
	throwsCode(() => new ButtonV2Builder().setBody('hi').addButton(' ', 'ok'), 'content/builder-invalid-input')
	throwsCode(() => new ButtonV2Builder().setBody('hi').addButton('OK', ' '), 'content/builder-invalid-input')
	throwsCode(() => buildLocationButtonCard({ latitude: 1, longitude: 2, name: ' ' }), 'content/location-card-invalid-spec')
	throwsCode(
		() => buildLocationButtonCard({ latitude: 1, longitude: 2, name: 'Place', buttonId: ' ' }),
		'content/location-card-invalid-spec'
	)
	throwsCode(() => buildViewOnceText(' '), 'content/view-once-text-invalid-text')
	throwsCode(() => buildStickerReaction({ chat: PEER, id: 'X1' }, ' '), 'content/sticker-reaction-invalid-text')
	// Controls: internal spaces in real text/labels stay legal.
	assert.ok(new ButtonBuilder().setBody('hi there').addReply('OK go', 'ok').build().protoBytes.length > 0)
	assert.ok(buildViewOnceText('halo dunia').protoBytes.length > 0)
	assert.ok(buildLocationButtonCard({ latitude: 1, longitude: 2, name: 'My Place' }).cardBytes.length > 0)
	// A whitespace-bearing send target never reaches the sender port.
	const seen = []
	const builder = new ButtonBuilder({
		send: async (jid) => {
			seen.push(jid)
			return { id: 'S1' }
		}
	})
		.setBody('hi')
		.addReply('OK', 'ok')
	await assert.rejects(builder.send(' @s.whatsapp.net'), (err) => err.code === 'content/builder-invalid-input')
	assert.deepEqual(seen, [])
})

test('HB-1004 add. 55: build results do not alias caller/sender-mutable objects', async () => {
	const secret = new Uint8Array(32).fill(7)
	const built = buildOutgoing({ interactive: { bodyText: 'hi' } }, { messageSecret: secret })
	secret[0] = 99
	assert.equal(built.messageSecret[0], 7)
	assert.notEqual(built.messageSecret, secret)

	const locationSender = {
		send: async (jid, content) => {
			if (content.location) {
				content.location.name = 'HACKED'
			}
			if (content.interactive) {
				content.interactive.bodyText = 'HACKED'
			}
			return { id: 'L1' }
		}
	}
	const location = await sendLocationButtonCard(locationSender, PEER, { latitude: 1, longitude: 2, name: 'Place' })
	assert.equal(location.location.location.name, 'Place')
	assert.notEqual(location.card.interactive.bodyText, 'HACKED')

	const stickerSender = {
		send: async (jid, content) => {
			content.reaction.text = 'HACKED'
			return {}
		}
	}
	const sticker = await sendStickerReaction(stickerSender, PEER, { chat: PEER, id: 'X1' }, '👍')
	assert.equal(sticker.content.reaction.text, '👍')

	const card = new ButtonBuilder().setBody('orig').setImage('https://example.com/a.jpg').addReply('OK', 'ok').toCard()
	const carousel = new CarouselBuilder().addCard([card])
	card.content.bodyText = 'HACKED-AFTER-ADDCARD'
	const first = carousel.build()
	assert.equal(first.content.interactive.cards[0].bodyText, 'orig')
	first.content.interactive.cards[0].bodyText = 'HACKED-VIA-BUILT'
	assert.equal(carousel.build().content.interactive.cards[0].bodyText, 'orig')
})

test('HB-698 add. 23: dispose+restart during sendOnce duplicate check stops before encrypt', async () => {
	let release
	let gets = 0
	const store = {
		upsert: () => {},
		get: () => {
			gets += 1
			if (gets === 2) {
				return new Promise((resolve) => {
					release = () => resolve(undefined)
				})
			}
			return undefined
		}
	}
	const h = makeHarness({ store })
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'C1' })
	pending.catch(() => {})
	await sleep(10)
	assert.equal(h.state.encryptPeers.length, 0)
	h.svc.dispose()
	h.svc.start()
	release()
	await assert.rejects(pending, (err) => err.code === 'messages/disposed')
	assert.equal(h.state.encryptPeers.length, 0)
	assert.equal(h.sent.length, 0)
	assert.equal(h.svc.deadLetters().length, 0)
	h.svc.dispose()
})

test('HB-698 add. 23: dispose+restart during bundle processing stops the second encrypt', async () => {
	let release
	let encrypts = 0
	const h = makeHarness(
		{ store: { upsert: () => {}, get: () => undefined } },
		{
			encryptForPeer: async (peer) => {
				encrypts += 1
				h.state.encryptPeers.push(peer)
				// HB-1045: the encrypt tries the per-device slot,
				// then the legacy bare-name candidate — a fresh
				// peer has no session under either, so both
				// refuse before bundle processing starts.
				if (encrypts <= 2) {
					throw new SignalError('no-session', 'no session')
				}
				return { kind: 'pkmsg', body: new Uint8Array([1]) }
			},
			processPeerBundle: () =>
				new Promise((resolve) => {
					release = resolve
				})
		}
	)
	const bundle = {
		registrationId: 1,
		identityKey: new Uint8Array(32),
		signedPreKey: { keyId: 1, publicKey: new Uint8Array(32), signature: new Uint8Array(64) },
		preKey: { keyId: 2, publicKey: new Uint8Array(32) }
	}
	const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: 'C2', peerBundle: bundle })
	pending.catch(() => {})
	await sleep(10)
	assert.equal(encrypts, 2)
	h.svc.dispose()
	h.svc.start()
	release()
	await assert.rejects(pending, (err) => err.code === 'messages/disposed')
	assert.equal(encrypts, 2)
	assert.equal(h.sent.length, 0)
	h.svc.dispose()
})

test('HB-698 add. 23: dispose during corrupt-peer reset refuses as disposed; control stays no-session', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const h = makeHarness(
			{ store: { upsert: () => {}, get: () => undefined } },
			{
				encryptForPeer: async () => {
					throw new SignalError('corrupt-session', 'corrupt')
				},
				resetPeer: () =>
					new Promise((resolve) => {
						release = () => {
							h.state.resetCalls += 1
							resolve()
						}
					})
			}
		)
		const pending = h.svc.send(PEER, { text: 'hi' }, { messageId: disposeMid ? 'C3' : 'C3C' })
		pending.catch(() => {})
		await sleep(10)
		if (disposeMid) {
			h.svc.dispose()
		}
		release()
		await assert.rejects(pending, (err) => err.code === (disposeMid ? 'messages/disposed' : 'messages/no-session'))
		assert.equal(h.sent.length, 0)
		h.svc.dispose()
	}
})

test('HB-698 add. 23 control: a clean send still resolves and sends one frame', async () => {
	const h = makeHarness({ store: { upsert: () => {}, get: () => undefined } })
	const stored = await h.svc.send(PEER, { text: 'hi' }, { messageId: 'CC1' })
	assert.equal(stored.id, 'CC1')
	assert.equal(h.sent.length, 1)
	h.svc.dispose()
})
