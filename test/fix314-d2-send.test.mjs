// fix314-d2-send.test.mjs — Batch D2 (3.0.14, final) regression
// tests for the send/relay batch:
// - HB-950 add. 1: PollManager boundary shapes are structured.
// - HB-988 add. 5: native-flow registries + BOT_CAPABILITY_TYPES
//   exports are copies/frozen; validation reads private tables.
// - HB-975 add. 3: relay validator stringify/caps are structured.
// - HB-1004 add. 4/11/13: send() snapshots opts + content once.
// - HB-676 add. 24: async refreshGroupParticipants rejection is
//   observed, never orphaned.
// - HB-1011: malformed encrypt provider results never ship.
// - HB-676 add. 29: async port.sendNode is awaited/observed.
// - HB-1004 add. 28/34/41: getter/Proxy snapshot sites.
// - HB-960 add. 3: legacyInteractive/allowLidWhenPnUnknown
//   non-booleans are refused up front.
// - HB-1004 add. 37 facet A: newsletter vote options snapshot.
//
// Fully offline: fake ports only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MentionReconciler, buildOutgoing } from '../dist/esm/services/content.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { BOT_CAPABILITY_TYPES, buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import {
	NATIVE_FLOW_BUTTON_LIMITS,
	NATIVE_FLOW_BUTTON_NAMES,
	WEB_SUPPORTED_INTERACTIVE_FLOWS,
	checkNativeFlowButtons,
	convertLegacyInteractive,
	prepareNativeFlowMessageForRelay
} from '../dist/esm/services/native-flow.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { QuizPollTracker, buildQuizPoll } from '../dist/esm/services/quiz-poll.js'
import {
	BroadcastRelay,
	KeepInChat,
	buildStickerReaction,
	sendStickerReaction,
	validateBroadcastJidList
} from '../dist/esm/services/relay-extras.js'
import { buildRichMenu } from '../dist/esm/services/rich-menu.js'
import { compileRichMessage } from '../dist/esm/services/rich-message.js'
import {
	ScheduledMessageRegistry,
	decryptWithRevealKey,
	encodeScheduledMessage,
	encryptWithRevealKey,
	generateRevealKey
} from '../dist/esm/services/scheduled.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const C_JID = '628333@s.whatsapp.net'
const OUTSIDER = '628999@s.whatsapp.net'
const GROUP = '120363001@g.us'
const NEWSLETTER = '120363001@newsletter'
const instantSleep = async () => {}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

class StubSignal {
	constructor() {
		this.encryptResult = undefined
		this.groupResult = undefined
		this.distributionEncryptResult = undefined
		this.encryptGate = undefined
		this.createGate = undefined
		this.distributionCalls = []
		this.groupSessionCalls = 0
	}

	async createGroupSession() {
		this.groupSessionCalls += 1
		if (this.createGate) {
			await this.createGate
		}

		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return this.groupResult !== undefined ? this.groupResult : plaintext
	}

	async decryptFromGroup() {
		throw new Error('not used by these tests')
	}

	async processGroupDistribution() {}

	async encryptForPeer(peerId, protoBytes) {
		if (this.encryptGate) {
			const gate = this.encryptGate
			this.encryptGate = undefined
			await gate
		}

		// Distribution plaintext carries the sender-key proto; the
		// test marks distribution results separately by peer list.
		if (this.distributionPeers?.includes(peerId)) {
			this.distributionCalls.push(peerId)
			if (this.distributionEncryptResult !== undefined) {
				return this.distributionEncryptResult
			}
		}

		return this.encryptResult !== undefined ? this.encryptResult : { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		throw new Error('not used by these tests')
	}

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

class FakePort {
	constructor(signal, meJid = A_JID) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
		this.sendNodeImpl = undefined
		this.tracked = true
	}

	sendNode(node) {
		if (this.sendNodeImpl) {
			return this.sendNodeImpl(node)
		}

		this.sent.push(node)
		return undefined
	}

	async sendNodeTracked(node) {
		if (this.trackedImpl) {
			return this.trackedImpl(node)
		}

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
		return () => set.delete(handler)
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

const makeService = (signal = new StubSignal()) => {
	const port = new FakePort(signal)
	// The tracked port is opt-in per test: delete it to exercise
	// the plain sendNode path.
	const service = new MessagesService(port, new TypedBus(), { sleep: instantSleep })
	service.start()
	return { port, service, signal }
}

const makePlainService = (signal = new StubSignal()) => {
	const port = new FakePort(signal)
	port.sendNodeTracked = undefined
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { port, service, signal, bus }
}

const getterSeq = (values) => {
	let reads = 0
	return () => values[Math.min(reads++, values.length - 1)]
}

const getterArray = (firstValues, rest = []) => {
	const next = getterSeq(firstValues)
	const arr = []
	Object.defineProperty(arr, '0', {
		get: () => next(),
		enumerable: true,
		configurable: true
	})
	rest.forEach((value, index) => {
		arr[index + 1] = value
	})
	return arr
}

const proxyLength = (entries, honestAfter = 2) => {
	let lengthReads = 0
	return new Proxy(entries, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				lengthReads += 1
				return lengthReads <= honestAfter ? 1 : target.length
			}

			return Reflect.get(target, prop, receiver)
		}
	})
}

test('HB-950 add. 1: PollManager refuses null opts, wrong-typed creator/secret and malformed vote inputs structurally', async () => {
	const fakeMessages = { onContent: undefined, send: async () => ({ id: 'P1' }) }
	const polls = new PollManager(fakeMessages)
	await assert.rejects(() => polls.createPoll(B_JID, 'Q?', ['Yes', 'No'], null), hasCode('messages/invalid-poll'))
	await assert.rejects(() => polls.createPoll(B_JID, 'Q?', ['Yes', 'No'], { creatorJid: 628111 }), hasCode('messages/invalid-poll'))
	await assert.rejects(
		() => polls.createPoll(B_JID, 'Q?', ['Yes', 'No'], { messageSecret: 'not-bytes' }),
		hasCode('messages/invalid-poll')
	)
	await assert.rejects(() => polls.createPoll(B_JID, 'Q?', ['Yes', 42]), hasCode('messages/invalid-poll'))
	assert.throws(
		() => polls.registerPoll({ id: 'P2', chatId: B_JID, name: 'Q?', options: ['Yes'], secret: 'not-bytes', creatorJid: 12345 }),
		hasCode('messages/invalid-poll')
	)
	const poll = await polls.createPoll(B_JID, 'Q?', ['Yes', 'No'], { creatorJid: A_JID })
	assert.throws(() => polls.decryptVote(null, poll.id, B_JID), hasCode('messages/invalid-vote'))
	assert.throws(() => polls.encryptVote([sha256HexOf('Yes')], poll.id, B_JID, A_JID, null), hasCode('messages/invalid-vote'))
	assert.throws(() => polls.encryptVote('not-array', poll.id, B_JID, A_JID, poll.secret), hasCode('messages/invalid-vote'))
	// Control: the roundtrip still works.
	const enc = polls.encryptVoteForPoll(poll.id, B_JID, ['Yes'])
	assert.deepEqual(polls.decryptVote(enc, poll.id, B_JID), [sha256HexOf('Yes')])
})

test('HB-988 add. 5: mutating the exported registries does not rewrite native-flow or capability validation', () => {
	NATIVE_FLOW_BUTTON_NAMES.delete('quick_reply')
	NATIVE_FLOW_BUTTON_NAMES.add('evil_button')
	WEB_SUPPORTED_INTERACTIVE_FLOWS.delete('cta_url')
	assert.throws(() => {
		NATIVE_FLOW_BUTTON_LIMITS.other = 99
	}, TypeError)
	assert.throws(() => {
		BOT_CAPABILITY_TYPES.AI_MEMORY = 99
	}, TypeError)
	assert.throws(() => {
		delete BOT_CAPABILITY_TYPES.AI_MEMORY
	}, TypeError)
	const checked = checkNativeFlowButtons([{ name: 'quick_reply' }])
	assert.deepEqual(checked.names, ['quick_reply'])
	assert.throws(() => checkNativeFlowButtons([{ name: 'evil_button' }]), hasCode('content/native-flow-unknown-button'))
	assert.throws(
		() => checkNativeFlowButtons(Array.from({ length: 4 }, () => ({ name: 'cta_url' }))),
		hasCode('content/native-flow-button-limit')
	)
	assert.deepEqual(checkNativeFlowButtons([{ name: 'cta_url' }]).androidOnlyNames, [])
	const bytes = buildMessageProto({
		richTagCard: { text: 'Halo', invokerJid: A_JID, caps: ['AI_MEMORY'] }
	})
	assert.deepEqual(parseMessageProto(bytes).content.richTagCard.caps, [4])
})

test('HB-975 add. 3: relay validator refuses circular/BigInt params, oversized messageParams and deep message chains structurally', () => {
	const flow = (extra) => ({ interactive: { buttons: [{ name: 'quick_reply', buttonParamsJson: '{}' }], ...extra } })
	assert.equal(prepareNativeFlowMessageForRelay(flow({})).buttons.length, 1)
	const circular = {}
	circular.self = circular
	assert.throws(
		() => prepareNativeFlowMessageForRelay({ interactive: { buttons: [{ name: 'quick_reply', buttonParamsJson: circular }] } }),
		hasCode('content/native-flow-invalid-button-params')
	)
	assert.throws(
		() => prepareNativeFlowMessageForRelay({ interactive: { buttons: [{ name: 'quick_reply', buttonParamsJson: { n: 1n } }] } }),
		hasCode('content/native-flow-invalid-button-params')
	)
	assert.throws(() => prepareNativeFlowMessageForRelay(flow({ messageParamsJson: circular })), (err) => err instanceof KernelError)
	assert.throws(
		() => prepareNativeFlowMessageForRelay(flow({ messageParamsJson: JSON.stringify({ pad: 'x'.repeat(200_000) }) })),
		hasCode('content/native-flow-params-too-large')
	)
	let deep = flow({})
	for (let i = 0; i < 100; i += 1) {
		deep = { message: deep }
	}

	assert.throws(() => prepareNativeFlowMessageForRelay(deep), hasCode('content/native-flow-wrapper-too-deep'))
	let wrapped = flow({})
	for (let i = 0; i < 17; i += 1) {
		wrapped = { ephemeralMessage: { message: wrapped } }
	}

	assert.throws(() => prepareNativeFlowMessageForRelay(wrapped), hasCode('content/native-flow-wrapper-too-deep'))
})

test('HB-1004 add. 4: content mutated during the encrypt await does not change the wire, the record or the retry', async () => {
	const { port, service, signal } = makeService()
	let release
	signal.encryptGate = new Promise((resolve) => {
		release = resolve
	})
	const content = { text: 'original-wire' }
	const sending = service.send(B_JID, content, { messageId: 'T1-ID' })
	await settle()
	content.text = 'mutated-after-build'
	release()
	const stored = await sending
	assert.equal(stored.content.text, 'original-wire')
	const frame = port.messages()[0]
	assert.ok(Buffer.from(frame.content[0].content).includes(Buffer.from('original-wire')))
	assert.ok(!Buffer.from(frame.content[0].content).includes(Buffer.from('mutated-after-build')))
	assert.equal(service.messageStore.get(B_JID, 'T1-ID').content.text, 'original-wire')
	service.dispose()
})

test('HB-1004 add. 4: a groupMembers mutation during distribution cannot supply an outsider', async () => {
	const { port, service, signal } = makeService()
	signal.distributionPeers = ['628333.0', '628999.0']
	let release
	signal.createGate = new Promise((resolve) => {
		release = resolve
	})
	const members = [C_JID]
	const sending = service.send(GROUP, { text: 'grup' }, { groupMembers: members })
	await settle()
	members.push(OUTSIDER)
	release()
	await sending
	assert.deepEqual(signal.distributionCalls, ['628333.0'])
	assert.ok(port.messages().every((node) => node.attrs.to !== OUTSIDER))
	service.dispose()
})

test('HB-1004 add. 4: BroadcastRelay recipients and dead letters keep the snapshot content', async () => {
	const seen = []
	const relay = new BroadcastRelay({
		send: async (jid, content) => {
			seen.push(content.text)
			content.text = 'mutated-by-first'
		}
	})
	const content = { text: 'relay-original' }
	const result = await relay.relay(['111@broadcast', '222@broadcast'], content)
	assert.deepEqual(seen, ['relay-original', 'relay-original'])
	assert.equal(result.delivered.length, 2)
	assert.ok(Buffer.from(result.protoBytes).includes(Buffer.from('relay-original')))

	const { service, signal } = makeService()
	signal.encryptResult = { kind: 'evil', body: 'x' }
	const doomed = { text: 'dead-original' }
	await assert.rejects(() => service.send(B_JID, doomed))
	doomed.text = 'dead-mutated-after'
	assert.equal(service.deadLetters().at(-1).content.text, 'dead-original')
	service.dispose()
})

test('HB-1004 add. 11: opts mutated while parked on the lock do not falsify the re-resolution; builder secret and scheduled entry are copies', async () => {
	const { service, signal } = makeService()
	let release
	signal.encryptGate = new Promise((resolve) => {
		release = resolve
	})
	const first = service.send(B_JID, { text: 'satu' })
	await settle()
	const opts = { alternateAddress: B_JID }
	const second = service.send(B_JID, { text: 'dua' }, opts)
	await settle()
	opts.alternateAddress = OUTSIDER
	release()
	await first
	const stored = await second
	assert.equal(stored.content.text, 'dua')
	service.dispose()

	const button = new ButtonBuilder()
	button.setBody('Halo')
	button.addReply('Ya', 'y1')
	const built1 = button.build()
	built1.messageSecret[0] ^= 0xff
	const built2 = button.build()
	assert.deepEqual(built2.protoBytes, built1.protoBytes)

	const registry = new ScheduledMessageRegistry()
	const key = generateRevealKey()
	const now = 1_700_000_000
	const entry = registry.add(
		{ chatId: B_JID, content: { text: 'nanti' }, sendAtSeconds: now + 3600, nowSeconds: now },
		key
	)
	entry.chatId = OUTSIDER
	entry.envelope.chatId = OUTSIDER
	entry.envelope.bytes[0] ^= 0xff
	const listed = registry.list(B_JID)
	assert.equal(listed.length, 1)
	assert.equal(listed[0].chatId, B_JID)
	assert.equal(listed[0].envelope.chatId, B_JID)
	assert.equal(registry.count(OUTSIDER), 0)
	registry.dispose()
})

test('HB-1004 add. 13: getter opts are snapshot once — id, viewOnce and groupMembers validate the value that leaves', async () => {
	const { port, service, signal } = makeService()
	signal.distributionPeers = ['628333.0', '628999.0']
	const idNext = getterSeq(['GOOD-ID', ''])
	const stored = await service.send(B_JID, { text: 'halo' }, {
		get messageId() {
			return idNext()
		}
	})
	assert.equal(stored.id, 'GOOD-ID')
	assert.equal(port.messages()[0].attrs.id, 'GOOD-ID')

	const viewNext = getterSeq(['v2', 'v9'])
	await service.send(B_JID, { text: 'sekali lihat' }, {
		get viewOnce() {
			return viewNext()
		}
	})

	const membersNext = getterSeq([[C_JID], [OUTSIDER]])
	await service.send(GROUP, { text: 'grup' }, {
		get groupMembers() {
			return membersNext()
		}
	})
	assert.deepEqual(signal.distributionCalls, ['628333.0'])
	service.dispose()
})

test('HB-676 add. 24: an async refreshGroupParticipants rejection is observed, never an unhandled rejection', async () => {
	const rejections = []
	const onRejection = (err) => rejections.push(err)
	process.on('unhandledRejection', onRejection)
	try {
		const identity = new IdentityMap()
		const reconciler = new MentionReconciler({
			identity,
			refreshGroupParticipants: async () => {
				throw new Error('refresh failed')
			}
		})
		const content = { extendedText: { text: 'Hi @111222333', mentions: ['111222333@lid'] } }
		const result = reconciler.reconcile(content, GROUP)
		assert.deepEqual(result, content)
		await settle()
		assert.equal(rejections.length, 0)
		reconciler.dispose()
	} finally {
		process.off('unhandledRejection', onRejection)
	}
})

test('HB-1011: malformed encrypt results never ship, commit or record distribution delivery', async () => {
	const { port, service, signal } = makeService()
	signal.encryptResult = { kind: 'evil', body: 'plaintext-string' }
	await assert.rejects(() => service.send(B_JID, { text: 'halo' }), hasCode('signal/encrypt-failed'))
	assert.equal(port.messages().length, 0)
	assert.equal(service.deadLetters().length, 1)

	signal.encryptResult = { kind: 'msg', body: new Uint8Array(0) }
	await assert.rejects(() => service.send(B_JID, { text: 'halo' }), hasCode('signal/encrypt-failed'))
	assert.equal(port.messages().length, 0)

	signal.encryptResult = undefined
	signal.groupResult = undefined
	signal.distributionPeers = ['628333.0']
	// Group ciphertext undefined: distribution lands, group frame must not.
	signal.groupResult = null
	await assert.rejects(
		() => service.send(GROUP, { text: 'grup' }, { groupMembers: [C_JID] }),
		hasCode('signal/encrypt-failed')
	)
	assert.equal(port.messages().filter((node) => node.attrs.to === GROUP).length, 0)
	service.dispose()

	// Distribution ciphertext malformed: member not recorded
	// delivered, so a fixed provider re-distributes next send.
	const second = makeService()
	second.signal.distributionPeers = ['628333.0']
	second.signal.distributionEncryptResult = { kind: 'evil', body: new Uint8Array([1]) }
	await assert.rejects(
		() => second.service.send(GROUP, { text: 'grup' }, { groupMembers: [C_JID] }),
		hasCode('signal/encrypt-failed')
	)
	assert.equal(second.port.messages().length, 0)
	second.signal.distributionEncryptResult = undefined
	await second.service.send(GROUP, { text: 'grup' }, { groupMembers: [C_JID] })
	assert.ok(second.signal.distributionCalls.length > 1, 'the member was re-supplied, not recorded delivered')
	assert.equal(second.port.messages().filter((node) => node.attrs.to === GROUP).length, 1)
	second.service.dispose()
})

test('HB-676 add. 29: an async sendNode rejection enters retry/dead-letter and a slow one gates resolution', async () => {
	const { port, service } = makePlainService()
	port.sendNodeImpl = async () => {
		throw new Error('socket closed')
	}

	await assert.rejects(() => service.send(B_JID, { text: 'halo' }))
	assert.equal(service.deadLetters().length, 1)
	assert.equal(port.messages().length, 0)

	let flushed = false
	port.sendNodeImpl = async (node) => {
		await new Promise((resolve) => setTimeout(resolve, 40))
		flushed = true
		port.sent.push(node)
	}

	const stored = await service.send(B_JID, { text: 'lambat' })
	assert.equal(flushed, true, 'send resolved only after the frame flushed')
	assert.equal(stored.content.text, 'lambat')
	service.dispose()
})

test('HB-676 add. 29: readMessages async port rejection surfaces on receipt-failed, never unhandled', async () => {
	const rejections = []
	const onRejection = (err) => rejections.push(err)
	process.on('unhandledRejection', onRejection)
	try {
		const port = new FakePort(new StubSignal())
		port.sendNodeTracked = undefined
		const bus = new TypedBus()
		const store = new MemoryMessageStore()
		const service = new MessagesService(port, bus, { sleep: instantSleep, store })
		service.start()
		const failures = []
		bus.on('messages.receipt-failed', (entry) => failures.push(entry))
		// HB-696 addendum 3: read receipts answer for inbound
		// records only, so seed one inbound record directly.
		await store.upsert(B_JID, { id: 'READ-1', chatId: B_JID, from: B_JID, fromMe: false, content: { text: 'halo' }, timestamp: 1700000000000 })
		port.sendNodeImpl = async () => {
			throw new Error('receipt socket closed')
		}

		// Batch 3.1.2 amendment (fix1917): the count settles
		// with the port ack — an async rejection is a refused
		// handoff, so it surfaces on receipt-failed and does
		// not count (the pre-fix1917 handoff counted as sent).
		const sent = await service.readMessages(B_JID, ['READ-1'])
		assert.equal(sent, 0)
		await settle()
		assert.equal(failures.length, 1)
		assert.equal(rejections.length, 0)
		service.dispose()
	} finally {
		process.off('unhandledRejection', onRejection)
	}
})

test('HB-1004 add. 28: getter sites — secureMeta label, scheduled chatId/album/IV, PDO keys, keep key, queue clock', async () => {
	// T1: label true for requiresBiz, false for the stamp read.
	const labelNext = getterSeq([true, false])
	const built = buildOutgoing(
		{ text: 'berlabel' },
		{
			get secureMetaServiceLabel() {
				return labelNext()
			}
		}
	)
	assert.equal(built.requiresBiz, true)
	assert.ok(built.messageSecret instanceof Uint8Array && built.messageSecret.length === 32)

	// T2 + T3: scheduled registry/envelope chatId agree; album cap holds.
	const registry = new ScheduledMessageRegistry()
	const key = generateRevealKey()
	const now = 1_700_000_000
	const chatNext = getterSeq([B_JID, OUTSIDER])
	const entry = registry.add(
		{
			get chatId() {
				return chatNext()
			},
			content: { text: 'nanti' },
			sendAtSeconds: now + 3600,
			nowSeconds: now
		},
		key
	)
	assert.equal(entry.chatId, B_JID)
	assert.equal(entry.envelope.chatId, B_JID)
	assert.equal(registry.count(B_JID), 1)
	assert.equal(registry.count(OUTSIDER), 0)
	registry.dispose()

	const image = {
		url: 'https://mmg.whatsapp.net/x',
		mimetype: 'image/jpeg',
		mediaKey: new Uint8Array(32).fill(1),
		fileSha256: new Uint8Array(32).fill(2),
		fileEncSha256: new Uint8Array(32).fill(3)
	}
	const itemsNext = getterSeq([[{ image }, { image }], [{ image }]])
	assert.throws(
		() =>
			encodeScheduledMessage(
				{
					chatId: B_JID,
					content: {
						album: {
							get items() {
								return itemsNext()
							}
						}
					},
					sendAtSeconds: now + 3600,
					nowSeconds: now
				},
				key
			),
		hasCode('scheduled/too-many-media')
	)

	// T7: IV getter validates 12, encrypts 5 — now one snapshot.
	const ivNext = getterSeq([new Uint8Array(12).fill(7), new Uint8Array(12).fill(7), new Uint8Array(5)])
	const payload = encryptWithRevealKey(new TextEncoder().encode('rahasia'), key, {
		get iv() {
			return ivNext()
		}
	})
	assert.equal(new TextDecoder().decode(decryptWithRevealKey(payload, key)), 'rahasia')

	// T4: PDO getter fields snapshot once.
	const idNext = getterSeq(['PDO-1', ''])
	const fromMeNext = getterSeq([true, 'yes'])
	const ownNext = getterSeq([[A_JID], 'not-array'])
	const keys = buildPdoResendKeys({
		get targetId() {
			return idNext()
		},
		targetRemoteJid: B_JID,
		get targetFromMe() {
			return fromMeNext()
		},
		get ownJids() {
			return ownNext()
		}
	})
	assert.equal(keys[0].id, 'PDO-1')
	assert.equal(keys[0].fromMe, true)

	// T5: keep key fromMe getter.
	const seen = []
	const keep = new KeepInChat({
		setKept: async (input) => {
			seen.push(input)
		}
	})
	const keepNext = getterSeq([true, true, 'yes'])
	await keep.keepMessage({
		chat: B_JID,
		id: 'K1',
		get fromMe() {
			return keepNext()
		}
	})
	assert.equal(seen[0].key.fromMe, true)

	// T6: SendQueue now getter.
	const nowNext = getterSeq([() => 1000, () => 1000, 42])
	const queue = new SendQueue(async () => 'ok', {
		get now() {
			return nowNext()
		},
		sleep: async () => {}
	})
	assert.equal(await queue.send(B_JID, { text: 'halo' }), 'ok')
	queue.dispose()
})

test('HB-1004 add. 34: Proxy-length caps and poll/sticker snapshot sites', async () => {
	assert.throws(
		() => validateBroadcastJidList(proxyLength(Array.from({ length: 300 }, (_, i) => `${1000 + i}@broadcast`))),
		hasCode('service/broadcast-invalid-list')
	)
	assert.throws(
		() => compileRichMessage(proxyLength(Array.from({ length: 100 }, () => ({ kind: 'text', text: 'x' })))),
		hasCode('content/rich-invalid-primitives')
	)

	// Poll create: sent == stored == hashed.
	const sentContents = []
	const polls = new PollManager({
		onContent: undefined,
		send: async (_chat, content) => {
			sentContents.push(content)
			return { id: 'PX' }
		}
	})
	const poll = await polls.createPoll(B_JID, 'Q?', getterArray(['Yes', 'Hacked'], ['No']), { creatorJid: A_JID })
	assert.deepEqual(sentContents[0].pollCreation.options, ['Yes', 'No'])
	assert.deepEqual(poll.options, ['Yes', 'No'])
	assert.deepEqual(poll.optionHashes, [sha256HexOf('Yes'), sha256HexOf('No')])

	// registerPoll: getter id + options alias.
	const regIdNext = getterSeq(['P9', 'P9', 42])
	const regOptions = ['A', 'B']
	const registered = polls.registerPoll({
		get id() {
			return regIdNext()
		},
		chatId: B_JID,
		name: 'Q?',
		options: regOptions
	})
	assert.equal(registered.id, 'P9')
	assert.equal(polls.getPoll('P9').id, 'P9')
	regOptions[0] = 'Z'
	assert.deepEqual(polls.getPoll('P9').options, ['A', 'B'])

	// Sticker reaction key getter.
	const chatNext = getterSeq([B_JID, OUTSIDER])
	const key = {
		get chat() {
			return chatNext()
		},
		id: 'S1'
	}
	const builtReaction = buildStickerReaction(key, '🔥')
	assert.equal(builtReaction.content.reaction.key.chat, B_JID)
	const sentTo = []
	await sendStickerReaction(
		{
			send: async (jid, content) => {
				sentTo.push([jid, content.reaction.key.chat])
			}
		},
		B_JID,
		{
			get chat() {
				return getterSeq([B_JID, OUTSIDER])()
			},
			id: 'S2'
		},
		'🔥'
	)
	assert.deepEqual(sentTo, [[B_JID, B_JID]])
})

test('HB-1004 add. 41: rich-menu/quiz/tracker/newsletter/photo/mentions snapshot sites', async () => {
	assert.throws(
		() =>
			buildRichMenu({
				body: { title: 'Menu', buttons: proxyLength(Array.from({ length: 100 }, (_, i) => `b${i}`)) }
			}),
		hasCode('content/rich-menu-invalid-spec')
	)
	assert.throws(
		() =>
			buildRichMenu({
				body: { title: 'Menu', buttons: ['Satu'] },
				cards: proxyLength(Array.from({ length: 100 }, () => ({})), 1)
			}),
		hasCode('content/rich-menu-invalid-spec')
	)

	const nameNext = getterSeq(['Quiz?', 'Quiz?', '', 42])
	const descriptor = buildQuizPoll({
		get name() {
			return nameNext()
		},
		values: ['Yes', 'No'],
		correctAnswer: 'Yes',
		hideVoter: true
	})
	assert.equal(descriptor.name, 'Quiz?')
	assert.equal(descriptor.pollCreation.name, 'Quiz?')

	const polls = new PollManager({ onContent: undefined, send: async () => ({ id: 'Q1' }) })
	polls.registerPoll({ id: 'Q1', chatId: GROUP, name: 'Quiz?', options: ['Yes', 'No'] })
	const tracker = new QuizPollTracker(polls)
	tracker.register('Q1', descriptor)
	descriptor.hideVoters = false
	descriptor.values[0] = 'Hacked'
	polls.ingestVoteByOptions({ pollId: 'Q1', voter: B_JID, selectedOptions: ['Yes'] })
	const results = tracker.getResults('Q1')
	assert.equal(results.voters, undefined, 'hidden voters stay hidden after alias mutation')
	assert.equal(results.correctAnswer, 'Yes')
	assert.equal(tracker.grade('Q1', B_JID), 'correct')
	const handedOut = tracker.descriptorFor('Q1')
	handedOut.hideVoters = false
	assert.equal(tracker.descriptorFor('Q1').hideVoters, true)

	// Newsletter vote option getter -> number.
	const portSeen = []
	const voter = new NewsletterVotePoll(async (vote) => {
		portSeen.push(vote)
	})
	const receipt41 = await voter.vote(NEWSLETTER, {
		serverId: 'SRV1',
		options: getterArray(['Yes', 42])
	})
	assert.deepEqual(receipt41.options, ['Yes'])
	assert.deepEqual(portSeen[0].options, ['Yes'])
	assert.equal(portSeen.length, 1)

	// Photo reactions: key getter + options alias.
	// HB-1037 addendum 2 fixture amendment: a real VP8L container.
	const webp = new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
	const sentChats = []
	const photoOptions = {
		upload: async (bytes) => ({
			url: 'https://mmg.whatsapp.net/x',
			mimetype: 'image/webp',
			fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
			mediaKey: new Uint8Array(32)
		}),
		send: async (chat) => {
			sentChats.push(chat)
		},
		sleep: async () => {}
	}
	const reactions = new PhotoReactions(photoOptions)
	photoOptions.send = 42
	const photoChatNext = getterSeq([B_JID, OUTSIDER])
	const sentCount = await reactions.sendStickerReaction(
		{
			get chat() {
				return photoChatNext()
			},
			id: 'PH1'
		},
		webp
	)
	assert.equal(sentCount, 1)
	assert.deepEqual(sentChats, [B_JID])
	reactions.dispose()

	// Legacy mentions getter -> string.
	const mentionsNext = getterSeq([[C_JID], 'evil-not-array'])
	const converted = convertLegacyInteractive({
		buttons: {
			contentText: 'Pilih',
			buttons: [{ displayText: 'Ya', buttonId: 'y1' }],
			get mentions() {
				return mentionsNext()
			}
		}
	})
	assert.deepEqual(converted.interactive.mentions, [C_JID])
})

test('HB-960 add. 3: legacyInteractive and allowLidWhenPnUnknown non-booleans are refused up front', async () => {
	const { port, service } = makeService()
	const legacy = {
		buttons: { contentText: 'Pilih', buttons: [{ displayText: 'Ya', buttonId: 'y1' }] }
	}
	await assert.rejects(() => service.send(B_JID, legacy, { legacyInteractive: 'yes' }), hasCode('messages/invalid-input'))
	await assert.rejects(() => service.send(B_JID, legacy, { legacyInteractive: 1 }), hasCode('messages/invalid-input'))
	await assert.rejects(
		() => service.send('111222333@lid', { text: 'halo' }, { allowLidWhenPnUnknown: 'yes' }),
		hasCode('messages/invalid-input')
	)
	assert.equal(port.messages().length, 0)
	assert.equal(service.deadLetters().length, 0)
	// Controls: booleans keep working; builder refuses too.
	await service.send(B_JID, legacy, { legacyInteractive: true })
	await service.send('111222333@lid', { text: 'halo' }, { allowLidWhenPnUnknown: true })
	assert.throws(() => buildOutgoing(legacy, { legacyInteractive: 'yes' }), hasCode('content/invalid-options'))
	service.dispose()
})

test('HB-1004 add. 37 facet A: newsletter vote receipt names the validated options, not the port-mutated vote', async () => {
	const voter = new NewsletterVotePoll(async (vote) => {
		vote.options[0] = ''
		vote.serverId = ''
	})
	const receipt = await voter.vote(NEWSLETTER, { serverId: 'SRV9', options: ['Yes'] })
	assert.deepEqual(receipt.options, ['Yes'])
	assert.equal(receipt.serverId, 'SRV9')

	const voter2 = new NewsletterVotePoll(async () => {})
	const receipt2 = await voter2.vote(NEWSLETTER, {
		serverId: 'SRV10',
		options: getterArray(['Yes', ''])
	})
	assert.deepEqual(receipt2.options, ['Yes'])
})
