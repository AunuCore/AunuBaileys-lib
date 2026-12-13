// fix320-g24.test.mjs — batch 3.0.20 group G24 (run-2729, focus
// messages-send): send-path cap/examined residue (HB-982
// addendum 77), vote poll-id identifier binding (HB-1018
// addendum 82), poll-send host-read residue (HB-1004 addendum
// 155), array-as-object residue on the poll boundary (HB-975
// addendum 51), duplicate vote hashes encoded twice (HB-795
// addendum 31), and buildOutgoing swallowing the structured
// mention-format verdict (HB-960 addendum 4). Fully offline
// against in-process fakes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { buildOutgoing, MentionReconciler, snapshotPlainValue } from '../dist/esm/services/content.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const LS = '\uD800'

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')
const hasCode = (code) => (error) => codeOf(error) === code
const pub = (fill) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 5
	bytes.fill(fill, 1)
	return bytes
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

function baseSignal() {
	return {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
}

function makeService(extra = {}) {
	const port = {
		signal: baseSignal(),
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		...(extra.port ?? {})
	}
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, ...(extra.options ?? {}) })
	service.start()
	return { port, bus, service }
}

function fakePollMessages() {
	const sent = []
	return {
		sent,
		onContent: undefined,
		async send(chatId, content, opts) {
			sent.push({ chatId, content, opts })
			return { id: 'POLLMSG1', chatId, from: SELF, fromMe: true, content, timestamp: 1 }
		}
	}
}

// ---- HB-982 addendum 77: send-path cap/examined residue --------------------

test('HB-982 addendum 77: snapshot refuses a 300,000-key object before any descriptor read', () => {
	let descriptors = 0
	const proxy = new Proxy(
		{},
		{
			ownKeys() {
				return Array.from({ length: 300000 }, (_, i) => 'k' + i)
			},
			getOwnPropertyDescriptor() {
				descriptors += 1
				return { enumerable: true, configurable: true, value: 1 }
			},
			get() {
				return 1
			}
		}
	)
	assert.throws(() => snapshotPlainValue(proxy), hasCode('content/invalid-shape'))
	assert.equal(descriptors, 0)

	// Control: a small object still snapshots whole, non-enumerable
	// keys stay excluded exactly as Object.keys excluded them.
	const small = { a: 1, b: 'x' }
	Object.defineProperty(small, 'hidden', { value: 2, enumerable: false })
	const copy = snapshotPlainValue(small)
	assert.deepEqual(Object.keys(copy).sort(), ['a', 'b'])
	assert.equal(copy.a, 1)
})

test('HB-982 addendum 77: createPoll refuses past 64 options after a bounded walk', async () => {
	const pm = new PollManager(fakePollMessages())
	let reads = 0
	const options = new Proxy([], {
		get(target, prop) {
			if (prop === 'length') {
				return 200000
			}

			if (typeof prop === 'string' && /^\d+$/.test(prop)) {
				reads += 1
				return 'opt' + prop
			}

			return Reflect.get(target, prop)
		}
	})
	await assert.rejects(() => pm.createPoll(PEER, 'Q?', options), hasCode('messages/invalid-poll'))
	assert.ok(reads <= 65, `expected a bounded walk, got ${reads} reads`)

	// Control: 64 options still create, 65 refuse.
	const maxed = await pm.createPoll(PEER, 'Q?', Array.from({ length: 64 }, (_, i) => 'opt' + i))
	assert.equal(maxed.options.length, 64)
	await assert.rejects(
		() => pm.createPoll(PEER, 'Q?', Array.from({ length: 65 }, (_, i) => 'opt' + i)),
		hasCode('messages/invalid-poll')
	)
})

test('HB-982 addendum 77: registerPoll caps the option count and the poll id length', () => {
	const pm = new PollManager(fakePollMessages())
	assert.throws(
		() => pm.registerPoll({ id: 'RP1', chatId: PEER, name: 'Q', options: Array.from({ length: 100000 }, (_, i) => 'opt' + i) }),
		hasCode('messages/invalid-poll')
	)
	assert.throws(
		() => pm.registerPoll({ id: 'I'.repeat(100000), chatId: PEER, name: 'Q', options: ['A'] }),
		hasCode('messages/invalid-poll')
	)

	// Control: a normal registration still lands.
	const poll = pm.registerPoll({ id: 'RP3', chatId: PEER, name: 'Q', options: ['A', 'B'] })
	assert.equal(poll.options.length, 2)
})

test('HB-982 addendum 77: encryptVote caps the selected hash count at 64', () => {
	const pm = new PollManager(fakePollMessages())
	const hashes = Array.from({ length: 5000 }, (_, i) => sha256HexOf('opt' + i))
	assert.throws(
		() => pm.encryptVote(hashes, 'POLL1', PEER, SELF, new Uint8Array(32).fill(3)),
		hasCode('messages/invalid-vote')
	)

	// Control: 64 distinct hashes still encrypt.
	const enc = pm.encryptVote(hashes.slice(0, 64), 'POLL1', PEER, SELF, new Uint8Array(32).fill(3))
	assert.ok(enc.encPayload.length > 0)
})

test('HB-982 addendum 77: readMessages leaves an overlong stored author unstamped', async () => {
	const longFrom = '9'.repeat(5000) + '@s.whatsapp.net'
	const store = {
		getInbound: async (chatId, id) => ({ id, chatId, from: longFrom, fromMe: false, content: { text: 'x' }, timestamp: 1 }),
		get: async () => undefined,
		upsert: async () => {}
	}
	const s = makeService({ options: { store } })
	const sentCount = await s.service.readMessages(GROUP, ['M1'])
	await settle()
	const receipt = s.port.sent.find((node) => node.tag === 'receipt')
	assert.equal(sentCount, 1)
	assert.equal(receipt?.attrs?.participant, undefined)
	s.service.dispose()

	// Control: a normal author is still stamped.
	const store2 = {
		getInbound: async (chatId, id) => ({ id, chatId, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 }),
		get: async () => undefined,
		upsert: async () => {}
	}
	const s2 = makeService({ options: { store: store2 } })
	await s2.service.readMessages(GROUP, ['M1'])
	await settle()
	const receipt2 = s2.port.sent.find((node) => node.tag === 'receipt')
	assert.equal(receipt2?.attrs?.participant, PEER)
	s2.service.dispose()
})

// ---- HB-1018 addendum 82: vote poll-id identifier binding ------------------

test('HB-1018 addendum 82: encryptVote refuses poll ids registerPoll would refuse', () => {
	const pm = new PollManager(fakePollMessages())
	const badId = 'P' + LS + 'X'
	assert.throws(
		() => pm.encryptVote([sha256HexOf('A')], badId, PEER, SELF, new Uint8Array(32).fill(3)),
		hasCode('messages/invalid-vote')
	)
	assert.throws(
		() => pm.registerPoll({ id: badId, chatId: PEER, name: 'Q', options: ['A'] }),
		hasCode('messages/invalid-poll')
	)
	assert.throws(
		() => pm.encryptVote([sha256HexOf('A')], 'P'.repeat(100000), PEER, SELF, new Uint8Array(32).fill(3)),
		hasCode('messages/invalid-vote')
	)
	assert.throws(
		() => pm.encryptVote([sha256HexOf('A')], 'POLL 1', PEER, SELF, new Uint8Array(32).fill(3)),
		hasCode('messages/invalid-vote')
	)

	// Controls: a lone-surrogate voter still refuses structurally
	// and a normal poll id still encrypts.
	assert.throws(
		() => pm.encryptVote([sha256HexOf('A')], 'POLL1', '628222' + LS + '@s.whatsapp.net', SELF, new Uint8Array(32).fill(3)),
		hasCode('messages/invalid-vote')
	)
	const enc = pm.encryptVote([sha256HexOf('A')], 'POLL1', PEER, SELF, new Uint8Array(32).fill(3))
	assert.ok(enc.encPayload.length > 0)
})

test('HB-1018 addendum 82: decryptVote and the name-based helpers bind the poll id too', () => {
	const pm = new PollManager(fakePollMessages())
	const secret = new Uint8Array(32).fill(5)
	pm.registerPoll({ id: 'POLLD', chatId: PEER, name: 'Q', options: ['A', 'B'], secret, creatorJid: SELF })
	const enc = pm.encryptVote([sha256HexOf('A')], 'POLLD', PEER, SELF, secret)
	assert.throws(() => pm.decryptVote(enc, 'P' + LS + 'X', PEER, SELF), hasCode('messages/invalid-vote'))
	assert.throws(() => pm.encryptVoteForPoll('P'.repeat(100000), PEER, ['A']), hasCode('messages/invalid-vote'))

	// Control: the recorded id still decrypts.
	assert.deepEqual(pm.decryptVote(enc, 'POLLD', PEER, SELF), [sha256HexOf('A')])
})

// ---- HB-1004 addendum 155: poll-send host-read residue ---------------------

test('HB-1004 addendum 155: throwing poll-send accessors take the structured refusal', async () => {
	const pm = new PollManager(fakePollMessages())
	await assert.rejects(
		() =>
			pm.createPoll(PEER, 'Q?', ['A', 'B'], {
				get selectableCount() {
					throw new Error('boom')
				}
			}),
		hasCode('messages/invalid-poll')
	)

	const options = ['A']
	Object.defineProperty(options, '1', {
		get() {
			throw new Error('boom')
		},
		enumerable: true,
		configurable: true
	})
	options.length = 2
	await assert.rejects(() => pm.createPoll(PEER, 'Q?', options), hasCode('messages/invalid-poll'))

	assert.throws(
		() =>
			pm.registerPoll({
				get id() {
					throw new Error('boom')
				},
				chatId: PEER,
				name: 'Q',
				options: ['A']
			}),
		hasCode('messages/invalid-poll')
	)

	assert.throws(
		() =>
			new PollManager({
				get onContent() {
					throw new Error('boom')
				},
				send: async () => ({})
			}),
		hasCode('service/invalid-request')
	)

	// Controls: a mistyped secret still refuses structurally and
	// a normal createPoll still lands.
	await assert.rejects(() => pm.createPoll(PEER, 'Q?', ['A'], { messageSecret: 'x' }), hasCode('messages/invalid-poll'))
	const poll = await pm.createPoll(PEER, 'Q?', ['A', 'B'])
	assert.equal(poll.options.length, 2)
})

// ---- HB-975 addendum 51: array accepted as object on the poll boundary ----

test('HB-975 addendum 51: array opts and an array messages service refuse structurally', async () => {
	const pm = new PollManager(fakePollMessages())
	const opts = []
	opts.selectableCount = 1
	await assert.rejects(() => pm.createPoll(PEER, 'Q?', ['A', 'B'], opts), hasCode('messages/invalid-poll'))
	await assert.rejects(() => pm.createPoll(PEER, 'Q?', ['A'], null), hasCode('messages/invalid-poll'))

	assert.throws(() => new PollManager([]), hasCode('service/invalid-request'))
	assert.throws(() => new PollManager(null), hasCode('service/invalid-request'))

	// A record without a send function constructs for vote-only
	// use, but createPoll refuses structurally instead of
	// throwing raw.
	const bare = new PollManager({ onContent: undefined })
	await assert.rejects(() => bare.createPoll(PEER, 'Q?', ['A']), hasCode('messages/invalid-poll'))
})

// ---- HB-795 addendum 31: duplicate vote hashes encoded twice --------------

test('HB-795 addendum 31: encryptVote collapses duplicate hashes first-wins', () => {
	const pm = new PollManager(fakePollMessages())
	const secret = new Uint8Array(32).fill(5)
	pm.registerPoll({ id: 'POLLD', chatId: PEER, name: 'Q', options: ['A', 'B'], secret, creatorJid: SELF })
	const h = sha256HexOf('A')
	const single = pm.encryptVote([h], 'POLLD', PEER, SELF, secret)
	const dup = pm.encryptVote([h, h], 'POLLD', PEER, SELF, secret)
	assert.equal(dup.encPayload.length, single.encPayload.length)
	assert.deepEqual(pm.decryptVote(dup, 'POLLD', PEER, SELF), [h])

	// Case variants of one hash collapse too (the ingest set is
	// case-insensitive).
	const mixed = pm.encryptVote([h.toUpperCase(), h], 'POLLD', PEER, SELF, secret)
	assert.equal(mixed.encPayload.length, single.encPayload.length)

	// Control: the name-based path keeps its collapse.
	const namedSingle = pm.encryptVoteForPoll('POLLD', PEER, ['A'])
	const namedDup = pm.encryptVoteForPoll('POLLD', PEER, ['A', 'A'])
	assert.equal(namedDup.encPayload.length, namedSingle.encPayload.length)
})

// ---- HB-960 addendum 4: buildOutgoing swallows the mention-format verdict -

test('HB-960 addendum 4: buildOutgoing propagates the structured mention-format refusal', () => {
	const identity = new IdentityMap()
	identity.link('628333@s.whatsapp.net', '111222333@lid')
	const reconciler = new MentionReconciler({ identity })
	const content = { extendedText: { text: 'Halo @111222333', mentions: ['111222333@lid'] } }

	assert.throws(() => reconciler.reconcile(content, PEER, 'bogus'), hasCode('content/invalid-mention-format'))
	assert.throws(
		() => buildOutgoing(content, { mentionReconciler: reconciler, chatJid: PEER, mentionFormat: 'bogus' }),
		hasCode('content/invalid-mention-format')
	)

	// Control: 'pn' still reconciles the LID mention to the PN form.
	const built = buildOutgoing(content, { mentionReconciler: reconciler, chatJid: PEER, mentionFormat: 'pn' })
	const bytes = Buffer.from(built.protoBytes).toString('latin1')
	assert.equal(bytes.includes('628333'), true)
	assert.equal(bytes.includes('111222333'), false)

	// Control: a host reconciler fault still fails open — the
	// message builds with its mentions as supplied.
	const faulty = {
		reconcile() {
			throw new Error('host boom')
		}
	}
	const failOpen = buildOutgoing(content, { mentionReconciler: faulty, chatJid: PEER, mentionFormat: 'pn' })
	const failOpenBytes = Buffer.from(failOpen.protoBytes).toString('latin1')
	assert.equal(failOpenBytes.includes('111222333'), true)
})

test('fix320-g24: no unhandled rejections leaked', async () => {
	await settle(120)
	assert.equal(unhandled, 0)
})
