// Phase 2 tests for the runtime set D-1487-D..K.
//
// Catalog-first (invariant D): the entries and golden vectors live in
// spec/catalog-fragments/p2-runtime.md, written before the modules.
// Honesty note (same as the fragment): the recorded facts are the
// surface names, options and defaults, and surface-level behaviour.
// Wire shapes for the new surfaces (quiz fields on the poll proto, a
// newsletter vote stanza, a sticker-reaction stanza) are NOT
// recorded, so the modules build validated LOCAL surfaces over the
// tree's existing ports and these tests prove the local contracts —
// never a server wire claim. Per-class deferred items are listed in
// the fragment and in the worker report.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { AntiDeleteWatcher, ANTI_DELETE_DEFAULT_MAX_MESSAGES, ANTI_DELETE_DEFAULT_TTL_MS } from '../dist/esm/services/anti-delete.js'
import { PhotoReactions, ReactionTapWatcher, isAnimatedWebp, isWebp, MAX_PHOTO_REACTIONS } from '../dist/esm/services/photo-reactions.js'
import { buildQuizPoll, QuizPollTracker } from '../dist/esm/services/quiz-poll.js'
import { NewsletterVotePoll } from '../dist/esm/services/newsletter-vote-poll.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { compareVersions, createVersionStore, newerVersion } from '../dist/esm/services/version-store.js'
import { ViewOnceDownloader, downloadViewOnce } from '../dist/esm/services/view-once-download.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const flush = () => new Promise((resolve) => setImmediate(resolve))

const CHAT = '628111@s.whatsapp.net'
const GROUP = '120363001@g.us'
const NEWSLETTER = '120363000@newsletter'

// ---------------------------------------------------------------- D: reconnect

// HB-985 fixture note: a socket whose connect() succeeds resets the
// manager's consecutive-failure streak, so backoff escalation and
// the maxAttempts budget are only observable across FAILED connects.
// The two tests below therefore script failing connects (each still
// reporting its unexpected close) instead of connect-then-drop
// cycles; their assertions are unchanged from the lifetime-attempt
// era.
const makeFakeSocket = ({ failConnect = false } = {}) => {
	const handlers = new Map()
	return {
		handlers,
		connectCalls: 0,
		endCalls: 0,
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => {
					if (handlers.get(event) === handler) {
						handlers.delete(event)
					}
				}
			}
		},
		async connect() {
			this.connectCalls += 1
			if (failConnect) {
				handlers.get('close')?.({ unexpected: true, code: 408 })
				throw new Error('connect failed')
			}
		},
		async end() {
			this.endCalls += 1
		},
		emitClose(info) {
			handlers.get('close')?.(info)
		}
	}
}

test('D: manager connects through the factory with the provided version and wires onSocket', async () => {
	const sockets = []
	const seenVersions = []
	const wired = []
	const manager = createReconnectManager({
		connect: ({ version }) => {
			seenVersions.push(version)
			const socket = makeFakeSocket()
			sockets.push(socket)
			return socket
		},
		onSocket: (socket) => wired.push(socket),
		versionProvider: async () => [2, 3000, 101],
		sleep: async () => {}
	})
	await manager.start()
	assert.equal(sockets.length, 1)
	assert.deepEqual(seenVersions, [[2, 3000, 101]])
	assert.equal(wired.length, 1)
	assert.equal(sockets[0].connectCalls, 1)
	assert.equal(manager.attempts, 1)
	await manager.dispose()
})

test('D: unexpected closes reconnect with the recorded 1s, 2s, 4s backoff (30s cap)', async () => {
	const sockets = []
	const delays = []
	const manager = createReconnectManager({
		connect: () => {
			// Three consecutive failed connects escalate the backoff;
			// the fourth connects and parks, so the recorded delays
			// are exactly the three failure waits.
			const socket = makeFakeSocket({ failConnect: sockets.length < 3 })
			sockets.push(socket)
			return socket
		},
		sleep: async (ms) => {
			delays.push(ms)
			await flush()
		}
	})
	await manager.start()

	assert.deepEqual(delays, [1000, 2000, 4000])
	assert.equal(sockets.length, 4)
	await manager.dispose()
})

test('D: a logged-out close (caller predicate) gives up and never reconnects', async () => {
	const sockets = []
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => {
			const socket = makeFakeSocket()
			sockets.push(socket)
			return socket
		},
		isLoggedOutClose: (info) => info.code === 401,
		onGiveUp: (code) => giveUps.push(code),
		sleep: async () => {}
	})
	await manager.start()
	sockets[0].emitClose({ unexpected: true, code: 401 })
	await flush()
	assert.deepEqual(giveUps, [401])
	assert.equal(sockets.length, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('D: deliberate closes do not reconnect; double start is refused; dispose stops a pending retry', async () => {
	const sockets = []
	let releaseSleep
	const manager = createReconnectManager({
		connect: () => {
			const socket = makeFakeSocket()
			sockets.push(socket)
			return socket
		},
		sleep: () =>
			new Promise((resolve) => {
				releaseSleep = resolve
			})
	})
	await manager.start()
	await assert.rejects(() => manager.start(), isCode('runtime/reconnect-already-started'))
	sockets[0].emitClose({ unexpected: false })
	await flush()
	assert.equal(sockets.length, 1)
	await manager.dispose()

	// A retry wait in flight at dispose time must not spawn a socket.
	const sockets2 = []
	const manager2 = createReconnectManager({
		connect: () => {
			const socket = makeFakeSocket()
			sockets2.push(socket)
			return socket
		},
		sleep: () =>
			new Promise((resolve) => {
				releaseSleep = resolve
			})
	})
	await manager2.start()
	sockets2[0].emitClose({ unexpected: true, code: 408 })
	await flush()
	await manager2.dispose()
	releaseSleep()
	await flush()
	assert.equal(sockets2.length, 1)
})

test('D: maxAttempts bounds the retries and reports give-up', async () => {
	const sockets = []
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => {
			const socket = makeFakeSocket({ failConnect: true })
			sockets.push(socket)
			return socket
		},
		maxAttempts: 2,
		onGiveUp: (code) => giveUps.push(code),
		sleep: async () => {
			await flush()
		}
	})
	// start() settles when the loop gives up without ever connecting.
	await manager.start()
	assert.equal(sockets.length, 2)
	assert.equal(giveUps.length, 1)
	await manager.dispose()
})

// ---------------------------------------------------------------- E: anti-delete

const fakeMessagesService = () => ({ onContent: undefined })

const storedText = (id, chatId = CHAT, from = '628222@s.whatsapp.net') => ({
	id,
	chatId,
	from,
	fromMe: false,
	content: { text: `pesan ${id}` },
	timestamp: 1_700_000_000_000
})

test('E: a deletion is reported with the retained copy; unknown deletions report no message', async () => {
	const messages = fakeMessagesService()
	const seen = []
	const watcher = new AntiDeleteWatcher(messages, (info) => seen.push(info))
	assert.equal(ANTI_DELETE_DEFAULT_MAX_MESSAGES, 2000)
	assert.equal(ANTI_DELETE_DEFAULT_TTL_MS, 6 * 60 * 60 * 1000)

	messages.onContent({ message: storedText('M1'), parsed: { content: { text: 'pesan M1' } } })
	assert.equal(watcher.size, 1)
	messages.onContent({
		message: storedText('DEL1'),
		parsed: { content: { delete: { key: { chat: CHAT, id: 'M1' } } } }
	})
	messages.onContent({
		message: storedText('DEL2'),
		parsed: { content: { delete: { key: { chat: CHAT, id: 'TIDAK-ADA' } } } }
	})
	assert.equal(seen.length, 2)
	assert.equal(seen[0].chat, CHAT)
	assert.equal(seen[0].deletedBy, '628222@s.whatsapp.net')
	assert.equal(seen[0].message.id, 'M1')
	assert.equal(seen[1].message, undefined)
	watcher.stop()
	assert.equal(watcher.size, 0)
	assert.equal(messages.onContent, undefined)
})

test('E: retention is bounded and expires; stop is idempotent', async () => {
	const messages = fakeMessagesService()
	let now = 1_000_000
	const watcher = new AntiDeleteWatcher(messages, () => {}, { maxMessages: 2, ttlMs: 1000, now: () => now })
	messages.onContent({ message: storedText('A'), parsed: { content: { text: 'a' } } })
	messages.onContent({ message: storedText('B'), parsed: { content: { text: 'b' } } })
	messages.onContent({ message: storedText('C'), parsed: { content: { text: 'c' } } })
	assert.equal(watcher.size, 2)
	assert.equal(watcher.retained(CHAT, 'A'), undefined)
	now += 1001
	assert.equal(watcher.retained(CHAT, 'C'), undefined)
	watcher.stop()
	watcher.stop()
})

// ---------------------------------------------------------------- F: photo reactions

// Structurally valid containers (HB-1037 addenda 2–3): the
// animated fixture carries VP8X animation flag + ANIM + ANMF
// frame evidence; the static one a bare VP8L image chunk.
const ANIMATED_WEBP = Buffer.from('524946465400000057454250565038580a000000020000000900000b0000414e494d06000000000000000000414e4d46280000000000000000000900000b0000000000005650384c0f0000002f09c002000000000000000000000000', 'hex')
const STATIC_WEBP = Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex')

test('F: webp animation detection matches the golden fixtures', () => {
	assert.equal(isWebp(ANIMATED_WEBP), true)
	assert.equal(isAnimatedWebp(ANIMATED_WEBP), true)
	assert.equal(isAnimatedWebp(STATIC_WEBP), false)
	assert.equal(isAnimatedWebp(Buffer.from('bukan webp sama sekali')), false)
	assert.equal(isWebp(new Uint8Array(4)), false)
})

test('F: distinct stickers upload once and are reused; sends cycle to count', async () => {
	let uploads = 0
	const sent = []
	const reactions = new PhotoReactions({
		upload: async (bytes) => {
			uploads += 1
			return { url: `https://mmg.whatsapp.net/${uploads}`, mimetype: 'image/webp', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32) }
		},
		send: async (chatId, content) => {
			sent.push({ chatId, content })
		},
		sleep: async () => {}
	})
	const key = { chat: GROUP, id: 'TARGET1' }
	const sentCount = await reactions.sendStickerReaction(key, [ANIMATED_WEBP, ANIMATED_WEBP, STATIC_WEBP], { count: 3, delayMs: 300 })
	assert.equal(sentCount, 3)
	assert.equal(uploads, 2)
	assert.equal(sent.length, 3)
	assert.equal(reactions.cachedUploads, 2)
	await reactions.sendStickerReaction(key, [ANIMATED_WEBP], { count: 1 })
	assert.equal(uploads, 2)
	assert.equal(MAX_PHOTO_REACTIONS, 30)
	await assert.rejects(() => reactions.sendStickerReaction(key, [], {}), isCode('runtime/photo-reaction-invalid-input'))
	reactions.dispose()
	await assert.rejects(() => reactions.sendStickerReaction(key, [ANIMATED_WEBP]), isCode('runtime/photo-reaction-disposed'))
})

test('F: non-webp input without a converter port is the recorded deferred refusal', async () => {
	const reactions = new PhotoReactions({
		upload: async () => ({ url: 'https://mmg.whatsapp.net/x', mimetype: 'image/webp', fileSha256: new Uint8Array(32) }),
		send: async () => {}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction({ chat: CHAT, id: 'T' }, [Buffer.from([0xff, 0xd8, 0xff, 0xe0])]),
		isCode('runtime/photo-reaction-conversion-unavailable')
	)
	reactions.dispose()
})

test('F: reaction taps filter removed, stale, unadmitted and cooled-down taps', async () => {
	let emit
	const source = {
		onReaction: (handler) => {
			emit = handler
			return () => {}
		}
	}
	const taps = []
	const now = 1_700_000_000_000
	const watcher = new ReactionTapWatcher(source, (event) => taps.push(event), {
		allow: (event) => event.reactor === '628111@s.whatsapp.net',
		cooldownMs: 3000,
		now: () => now
	})
	const base = { key: { chat: CHAT, id: 'M1' }, emoji: '🔥', reactor: '628111@s.whatsapp.net', timestampMs: now }
	emit({ ...base })
	emit({ ...base })
	emit({ ...base, removed: true })
	emit({ ...base, timestampMs: now - 61_000 })
	emit({ ...base, reactor: '629999@s.whatsapp.net' })
	assert.equal(taps.length, 1)
	watcher.stop()
	emit({ ...base, timestampMs: now })
	assert.equal(taps.length, 1)
})

// ---------------------------------------------------------------- G: quiz poll

test('G: quiz descriptor validates the correct answer and carries the golden pollCreation bytes', () => {
	const descriptor = buildQuizPoll({ name: 'Capital of India?', values: ['Delhi', 'Mumbai'], correctAnswer: 'Delhi', hideVoter: true, canAddOption: true })
	assert.equal(descriptor.correctAnswerIndex, 0)
	assert.equal(descriptor.hideVoters, true)
	assert.equal(descriptor.canAddOption, true)
	assert.equal(descriptor.pollCreation.selectableCount, 1)
	const bytes = buildMessageProto({ pollCreation: descriptor.pollCreation })
	assert.equal(
		Buffer.from(bytes).toString('hex'),
		'8204ac0112114361706974616c206f6620496e6469613f1a490a0544656c68691240376431353530623834346666353836613630323332313663303632363331303565656430613834396132613166363962623838363261623238386438636461621a4a0a064d756d6261691240396632626136393831653336656130666361366331366634326536343133643738386432613734393962386237663431386335643736663132643139316630322001'
	)
	assert.deepEqual(parseMessageProto(bytes).content, { pollCreation: descriptor.pollCreation })
	assert.throws(() => buildQuizPoll({ name: 'Q', values: ['A', 'B'], correctAnswer: 'C' }), isCode('runtime/quiz-answer-not-an-option'))
	assert.throws(() => buildQuizPoll({ name: 'Q', values: ['A'] }), isCode('runtime/quiz-invalid-input'))
})

test('G: hidden-voter results withhold identities; grading uses the descriptor answer', () => {
	const manager = new PollManager({ onContent: undefined })
	const poll = manager.registerPoll({ id: 'POLL1', chatId: GROUP, name: 'Capital of India?', options: ['Delhi', 'Mumbai'] })
	manager.ingestDecodedVote({ pollId: poll.id, voter: '628222@s.whatsapp.net', selectedHashes: [sha256HexOf('Delhi')] })
	manager.ingestDecodedVote({ pollId: poll.id, voter: '628333@s.whatsapp.net', selectedHashes: [sha256HexOf('Mumbai')] })

	const tracker = new QuizPollTracker(manager)
	tracker.register(poll.id, buildQuizPoll({ name: 'Capital of India?', values: ['Delhi', 'Mumbai'], correctAnswer: 'Delhi', hideVoter: true }))
	const hidden = tracker.getResults(poll.id)
	assert.equal(hidden.counts['Delhi'], 1)
	assert.equal(hidden.totalVoters, 2)
	assert.equal(hidden.voters, undefined)
	assert.equal(hidden.correctAnswer, 'Delhi')
	assert.equal(tracker.grade(poll.id, '628222@s.whatsapp.net'), 'correct')
	assert.equal(tracker.grade(poll.id, '628333@s.whatsapp.net'), 'incorrect')
	assert.equal(tracker.grade(poll.id, '628444@s.whatsapp.net'), 'no-vote')

	tracker.register(poll.id, buildQuizPoll({ name: 'Capital of India?', values: ['Delhi', 'Mumbai'], correctAnswer: 'Delhi' }))
	const visible = tracker.getResults(poll.id)
	assert.deepEqual(visible.voters, ['628222@s.whatsapp.net', '628333@s.whatsapp.net'])
})

// ---------------------------------------------------------------- H: newsletter vote

test('H: without a transport port the vote refuses structurally (wire deferred)', async () => {
	const voter = new NewsletterVotePoll()
	await assert.rejects(() => voter.vote(NEWSLETTER, { serverId: '100', options: ['A'] }), isCode('runtime/newsletter-vote-no-transport'))
	await assert.rejects(() => voter.vote(CHAT, { serverId: '100', options: ['A'] }), isCode('runtime/newsletter-vote-invalid-target'))
	await assert.rejects(() => voter.vote(NEWSLETTER, { options: ['A'] }), isCode('runtime/newsletter-vote-invalid-input'))
	await assert.rejects(() => voter.vote(NEWSLETTER, { serverId: '100', options: [] }), isCode('runtime/newsletter-vote-invalid-input'))
})

test('H: with a port the validated vote is cast and receipted locally', async () => {
	const cast = []
	const voter = new NewsletterVotePoll(
		async (vote) => {
			cast.push(vote)
			return { acknowledged: true }
		},
		{ now: () => 4242 }
	)
	const receipt = await voter.vote(NEWSLETTER, { serverId: '100', options: ['A', 'B'] })
	assert.deepEqual(cast, [{ jid: NEWSLETTER, serverId: '100', options: ['A', 'B'] }])
	assert.equal(receipt.sentAt, 4242)
	assert.equal(receipt.serverId, '100')
	const failing = new NewsletterVotePoll(async () => {
		throw new Error('down')
	})
	await assert.rejects(() => failing.vote(NEWSLETTER, { id: 'X1', options: ['A'] }), isCode('runtime/newsletter-vote-failed'))
})

test('H: a port answer of acknowledged: false fails without a receipt (HB-728)', async () => {
	const declined = new NewsletterVotePoll(async () => ({ acknowledged: false }), { now: () => 4242 })
	await assert.rejects(
		() => declined.vote(NEWSLETTER, { serverId: '100', options: ['A'] }),
		isCode('runtime/newsletter-vote-not-acknowledged')
	)
	// A void answer keeps the old receipt, exactly like acknowledged: true.
	const silent = new NewsletterVotePoll(async () => undefined, { now: () => 4242 })
	const receipt = await silent.vote(NEWSLETTER, { serverId: '100', options: ['A'] })
	assert.equal(receipt.sentAt, 4242)
	assert.equal(receipt.serverId, '100')
})

// ---------------------------------------------------------------- I: send queue

const scriptedClock = () => {
	const clock = {
		now: 0,
		nowFn: () => clock.now,
		sleep: async (ms) => {
			clock.now += ms
		}
	}
	return clock
}

test('I: global and per-chat gaps pace send starts serially', async () => {
	const clock = scriptedClock()
	const starts = []
	const queue = new SendQueue(
		async (chatId) => {
			starts.push({ chatId, at: clock.now })
			return 'ok'
		},
		{ minDelayMs: 1500, perChatDelayMs: 3000, maxPerMinute: 20, now: clock.nowFn, sleep: clock.sleep }
	)
	const results = await Promise.all([queue.send(CHAT, { text: 'a' }), queue.send(CHAT, { text: 'b' }), queue.send(GROUP, { text: 'c' })])
	assert.deepEqual(results, ['ok', 'ok', 'ok'])
	assert.deepEqual(
		starts.map((entry) => entry.at),
		[0, 3000, 4500]
	)
	await queue.idle()
	queue.dispose()
})

test('I: the per-minute cap holds a rolling window; one failure does not kill the queue', async () => {
	const clock = scriptedClock()
	const starts = []
	const queue = new SendQueue(
		async (chatId, content) => {
			starts.push(clock.now)
			if (content.text === 'boom') {
				throw new Error('send failed')
			}

			return content.text
		},
		{ maxPerMinute: 2, now: clock.nowFn, sleep: clock.sleep }
	)
	const first = queue.send(CHAT, { text: 'one' })
	const bad = queue.send(CHAT, { text: 'boom' })
	const third = queue.send(CHAT, { text: 'three' })
	assert.equal(await first, 'one')
	await assert.rejects(bad, /send failed/)
	assert.equal(await third, 'three')
	assert.deepEqual(starts, [0, 0, 60_000])
	queue.dispose()
})

test('I: dispose rejects waiting entries and later sends', async () => {
	const clock = scriptedClock()
	let release
	const queue = new SendQueue(
		async () => {
			await new Promise((resolve) => {
				release = resolve
			})
			return 'done'
		},
		{ now: clock.nowFn, sleep: clock.sleep }
	)
	const inflight = queue.send(CHAT, { text: 'first' })
	await flush()
	assert.equal(typeof release, 'function')
	const waiting = queue.send(CHAT, { text: 'second' })
	queue.dispose()
	await assert.rejects(waiting, isCode('runtime/send-queue-disposed'))
	await assert.rejects(queue.send(CHAT, { text: 'third' }), isCode('runtime/send-queue-disposed'))
	release()
	assert.equal(await inflight, 'done')
})

// ---------------------------------------------------------------- J: version memory

const memoryStorage = (initial) => {
	const box = { text: initial }
	return {
		box,
		read: async () => box.text,
		write: async (text) => {
			box.text = text
		}
	}
}

test('J: compareVersions is lexicographic with zero-filled components', () => {
	assert.ok(compareVersions([2, 3000, 101], [2, 3000, 100]) > 0)
	assert.ok(compareVersions([2, 3000], [2, 3000, 0]) === 0)
	assert.ok(compareVersions([2, 2999, 999], [2, 3000, 0]) < 0)
	assert.deepEqual(newerVersion([1, 9], [1, 10]), [1, 10])
	assert.throws(() => compareVersions([1, -1], [1]), isCode('runtime/version-invalid'))
})

test('J: resolve never falls back to an older revision and persists a newer fetch', async () => {
	const storage = memoryStorage(JSON.stringify({ version: [2, 3000, 100] }))
	const older = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 99] })
	assert.deepEqual(await older.resolve(), [2, 3000, 100])

	const newer = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 101] })
	assert.deepEqual(await newer.resolve(), [2, 3000, 101])
	assert.deepEqual(JSON.parse(storage.box.text), { version: [2, 3000, 101] })

	const failing = createVersionStore({
		storage,
		fetchLatest: async () => {
			throw new Error('offline')
		}
	})
	assert.deepEqual(await failing.resolve(), [2, 3000, 101])

	const empty = createVersionStore({
		storage: memoryStorage(undefined),
		fetchLatest: async () => {
			throw new Error('offline')
		}
	})
	await assert.rejects(() => empty.resolve(), isCode('runtime/version-unavailable'))

	const malformed = createVersionStore({ storage, fetchLatest: async () => [2, 'x'] })
	await assert.rejects(() => malformed.resolve(), isCode('runtime/version-invalid'))

	const corrupt = createVersionStore({ storage: memoryStorage('{bukan json'), fetchLatest: async () => [3, 0, 0] })
	assert.deepEqual(await corrupt.resolve(), [3, 0, 0])
})

test('J: the file-backed store survives a restart (new instance reads the memory)', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'wa-version-'))
	try {
		const file = join(dir, 'wa-version.json')
		const first = createVersionStore({ file, fetchLatest: async () => [2, 3000, 101] })
		assert.deepEqual(await first.resolve(), [2, 3000, 101])
		assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: [2, 3000, 101] })
		const restarted = createVersionStore({ file })
		assert.deepEqual(await restarted.remembered(), [2, 3000, 101])
		assert.deepEqual(await restarted.resolve(), [2, 3000, 101])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- K: view-once download

const viewOnceImage = (overrides = {}) => ({
	id: 'VO1',
	chatId: CHAT,
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000_000,
	viewOnce: 'v2',
	content: {
		image: {
			url: 'https://mmg.whatsapp.net/vo1',
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32),
			mediaKey: new Uint8Array(32).fill(7),
			caption: 'sekali lihat',
			...overrides
		}
	}
})

test('K: downloads a view-once image through the media port and returns type/data/caption', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([1, 2, 3])
	})
	const result = await downloader.downloadViewOnce(viewOnceImage())
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [1, 2, 3])
	assert.equal(result.caption, 'sekali lihat')
	assert.equal(requests[0].mediaType, 'image')
	assert.equal(requests[0].url, 'https://mmg.whatsapp.net/vo1')
})

test('K: a reply resolves through the quoted message; missing key is the recorded clear error', async () => {
	const reply = {
		id: 'R1',
		chatId: CHAT,
		from: '628222@s.whatsapp.net',
		fromMe: false,
		timestamp: 1_700_000_000_000,
		content: { text: 'balasan', quoted: { id: 'VO1', sender: '628222@s.whatsapp.net' } }
	}
	const viaHelper = await downloadViewOnce(async () => new Uint8Array([9]), reply, viewOnceImage())
	assert.equal(viaHelper.type, 'image')
	assert.deepEqual([...viaHelper.data], [9])

	const downloader = new ViewOnceDownloader(async () => new Uint8Array([0]))
	await assert.rejects(() => downloader.downloadViewOnce(viewOnceImage({ mediaKey: undefined })), isCode('runtime/view-once-key-missing'))
	const plain = viewOnceImage()
	delete plain.viewOnce
	plain.content.image.viewOnce = undefined
	await assert.rejects(() => downloader.downloadViewOnce(plain), isCode('runtime/not-view-once'))
	await assert.rejects(() => downloader.downloadViewOnce(reply), isCode('runtime/view-once-no-media'))
})
