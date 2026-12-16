// fix308-e-services.test.mjs — Batch E regression tests for
// release 3.0.8 (services layer):
// - HB-791 add. 1: the reconnect manager's close subscription sat
//   outside any try/catch — a socket whose `events.on` throws when
//   called (or whose `events` getter throws during the shape
//   check) passed validation and killed the retry loop silently
//   (running stayed true, onGiveUp never fired). Both shapes are
//   now ordinary failed attempts.
// - HB-862: encryptWithRevealKey(plaintext, key, null) dereferenced
//   the explicit null options into a raw TypeError with no code.
// - HB-872: VersionStore.resolve() discarded a freshly fetched
//   newer version when the persistence write rejected, and a
//   storage READ rejection stopped resolve() before the fetch was
//   even tried — the client then fell back BELOW the remembered
//   version, breaking the module's monotonicity contract.
// - HB-676 add. 7: PhotoReactions never validated the injected
//   sleep (a truthy non-function escaped the send loop as a raw
//   "sleep is not a function"; a throwing sleep escaped raw).
// - HB-676 add. 8: an injected clock that throws when CALLED
//   escaped raw from MediaService.refreshMediaConn/uploadMedia
//   and from RecentMessageStore.remember/get/prune.
// - HB-676 add. 11: newsletterBatchAction's injected sleep was
//   never validated, and the loop's sleep await sat outside the
//   per-item guard — a failing sleep aborted the whole batch with
//   a raw error and discarded the collected outcomes.
// - HB-676 add. 12: MediaService accepted a non-function injected
//   fetch at construction, then burned the attempt budget and
//   reported misleading host-failure codes.
//
// Fully offline: fake ports, fake storage, fake clocks only.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'
import { decryptWithRevealKey, encryptWithRevealKey } from '../dist/esm/services/scheduled.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const instantSleep = async () => {}

/** Resolve to { settled, error? } — a promise that outlives the watchdog reports settled: false. */
const timed = async (promise, ms) => {
	let timer
	const watchdog = new Promise((resolve) => {
		timer = setTimeout(() => resolve('TIMEOUT'), ms)
	})
	const result = await Promise.race([
		promise.then(
			() => ({ settled: true }),
			(error) => ({ settled: true, error })
		),
		watchdog
	])
	clearTimeout(timer)
	return result === 'TIMEOUT' ? { settled: false } : result
}

// ---- HB-791 addendum 1 ----------------------------------------------------------

const healthySocket = () => {
	const handlers = new Map()
	return {
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => handlers.delete(event)
			}
		},
		connect: async () => {},
		end: async () => {}
	}
}

test('HB-791 add. 1: a socket whose events.on throws is a failed attempt — the loop retries and gives up', async () => {
	let giveUps = 0
	const manager = createReconnectManager({
		connect: async () => ({
			events: {
				on: () => {
					throw new Error('on blew up')
				}
			},
			connect: async () => {},
			end: async () => {}
		}),
		sleep: instantSleep,
		maxAttempts: 3,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	const started = await timed(manager.start(), 3000)
	assert.equal(started.settled, true, 'start() must settle: the loop must not die silently on the subscription throw')
	assert.equal(giveUps, 1, 'onGiveUp must fire once the attempt budget is spent')
	assert.equal(manager.attempts, 3)
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('HB-791 add. 1: a socket whose events getter throws during the shape check is a failed attempt too', async () => {
	let giveUps = 0
	const manager = createReconnectManager({
		connect: async () => {
			const socket = { connect: async () => {}, end: async () => {} }
			Object.defineProperty(socket, 'events', {
				get() {
					throw new Error('events getter blew up')
				}
			})
			return socket
		},
		sleep: instantSleep,
		maxAttempts: 2,
		onGiveUp: () => {
			giveUps += 1
		}
	})
	const started = await timed(manager.start(), 3000)
	assert.equal(started.settled, true, 'start() must settle: the shape check itself must not throw out of the attempt')
	assert.equal(giveUps, 1)
	assert.equal(manager.running, false)
	await manager.dispose()
})

test('HB-791 add. 1 control: a healthy socket still connects and start() settles on the first success', async () => {
	const socket = healthySocket()
	const manager = createReconnectManager({
		connect: async () => socket,
		sleep: instantSleep,
		maxAttempts: 3
	})
	const started = await timed(manager.start(), 3000)
	assert.equal(started.settled, true)
	assert.equal(manager.attempts, 1)
	assert.equal(manager.running, true)
	await manager.dispose()
	assert.equal(manager.running, false)
})

// ---- HB-862 ----------------------------------------------------------------------

const REVEAL_KEY = new Uint8Array(32).fill(7)

test('HB-862: encryptWithRevealKey refuses an explicit null options with the structured input error', () => {
	assert.throws(() => encryptWithRevealKey(new Uint8Array([1, 2, 3]), REVEAL_KEY, null), hasCode('scheduled/invalid-input'))
	assert.throws(() => encryptWithRevealKey(new Uint8Array([1, 2, 3]), REVEAL_KEY, 42), hasCode('scheduled/invalid-input'))
	assert.throws(() => encryptWithRevealKey(new Uint8Array([1, 2, 3]), REVEAL_KEY, 'fast'), hasCode('scheduled/invalid-input'))
})

test('HB-862 control: omitted and object options still encrypt and round-trip', () => {
	const plaintext = new Uint8Array([9, 8, 7, 6])
	const sealedDefault = encryptWithRevealKey(plaintext, REVEAL_KEY)
	assert.deepEqual(decryptWithRevealKey(sealedDefault, REVEAL_KEY), plaintext)
	const sealedIv = encryptWithRevealKey(plaintext, REVEAL_KEY, { iv: new Uint8Array(12).fill(3) })
	assert.deepEqual(decryptWithRevealKey(sealedIv, REVEAL_KEY), plaintext)
	assert.deepEqual(encryptWithRevealKey(plaintext, REVEAL_KEY, { iv: new Uint8Array(12).fill(3) }), sealedIv)
})

// ---- HB-872 ----------------------------------------------------------------------

test('HB-872: a failed persistence write does not discard the freshly fetched newer version', async () => {
	const store = createVersionStore({
		storage: {
			read: async () => JSON.stringify({ version: [2, 3000, 100] }),
			write: async () => {
				throw new Error('disk full')
			}
		},
		fetchLatest: async () => [2, 3000, 200]
	})
	assert.deepEqual(await store.resolve(), [2, 3000, 200], 'resolve() must return the fetched version even when the write fails')
})

test('HB-872: a failed storage read does not stop resolve() from fetching', async () => {
	let written
	const store = createVersionStore({
		storage: {
			read: async () => {
				throw new Error('io error')
			},
			write: async (text) => {
				written = text
			}
		},
		fetchLatest: async () => [2, 3000, 300]
	})
	assert.deepEqual(await store.resolve(), [2, 3000, 300])
	assert.equal(JSON.parse(written).version.join(','), '2,3000,300', 'the fetched version is still persisted after the read failure')
})

test('HB-872 control: healthy storage persists the fetched version and a later failed fetch returns it', async () => {
	let text
	const storage = {
		read: async () => text,
		write: async (value) => {
			text = value
		}
	}
	const store = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 400] })
	assert.deepEqual(await store.resolve(), [2, 3000, 400])
	const offline = createVersionStore({
		storage,
		fetchLatest: async () => {
			throw new Error('offline')
		}
	})
	assert.deepEqual(await offline.resolve(), [2, 3000, 400], 'the remembered version remains the floor when the fetch fails')
})

// ---- HB-676 addendum 7 ------------------------------------------------------------

const PEER = '628222@s.whatsapp.net'
const REACTION_KEY = { chat: PEER, id: 'MSG1' }
// HB-1037 addendum 2 fixture amendment: a real VP8L container
// (a bare RIFF/WEBP header is no longer a webp sticker).
const webpBytes = () => new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))
const makeReactions = (overrides = {}) => {
	const sent = []
	const reactions = new PhotoReactions({
		// HB-974 + HB-1018 addendum 86: a healthy upload answer
		// carries the full descriptor (url + fileSha256 +
		// mediaKey); a bare-url answer is refused at prepare().
		upload: async (bytes) => ({ url: 'https://mmg.whatsapp.net/sticker.webp', mimetype: 'image/webp', fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()), mediaKey: new Uint8Array(32).fill(7) }),
		send: async (chatId, content) => {
			sent.push({ chatId, content })
		},
		...overrides
	})
	return { reactions, sent }
}

test('HB-676 add. 7: a non-function sleep is refused at construction', () => {
	assert.throws(
		() =>
			new PhotoReactions({
				upload: async () => ({ url: 'https://mmg.whatsapp.net/x.webp' }),
				send: async () => {},
				sleep: 42
			}),
		hasCode('runtime/photo-reaction-invalid-options')
	)
})

test('HB-676 add. 7: a throwing sleep surfaces as a structured error, not the raw throw', async () => {
	const { reactions, sent } = makeReactions({
		sleep: async () => {
			throw new Error('boom-sleep')
		}
	})
	await assert.rejects(
		() => reactions.sendStickerReaction(REACTION_KEY, [webpBytes()], { count: 2, delayMs: 5 }),
		(err) => err instanceof KernelError && err.code === 'service/photo-reaction-sleep-failed' && err.context.reason === 'boom-sleep'
	)
	assert.equal(sent.length, 1, 'the first send landed before the failing sleep')
})

test('HB-676 add. 7 control: a healthy sleep paces every send after the first', async () => {
	let sleepCalls = 0
	const { reactions, sent } = makeReactions({
		sleep: async () => {
			sleepCalls += 1
		}
	})
	assert.equal(await reactions.sendStickerReaction(REACTION_KEY, [webpBytes()], { count: 3, delayMs: 5 }), 3)
	assert.equal(sleepCalls, 2)
	assert.equal(sent.length, 3)
})

// ---- HB-676 addendum 8 (+ addendum 12) ---------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const mediaConnResult = (hosts) =>
	node('iq', { type: 'result' }, [
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, hosts.map((hostname) => node('host', { hostname })))
	])
const makeMediaPort = (responder) => {
	const port = {
		queries: [],
		sendNode() {},
		async query(queriedNode) {
			port.queries.push(queriedNode)
			return responder(queriedNode)
		},
		onNode() {
			return () => {}
		},
		state() {
			return 'registered'
		},
		creds() {
			return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
		},
		get signal() {
			return undefined
		},
		get identity() {
			return undefined
		}
	}
	return port
}

test('HB-676 add. 8: a throwing injected clock surfaces as service/clock-failed from refreshMediaConn', async () => {
	const port = makeMediaPort(() => mediaConnResult(['m1.example']))
	const media = new MediaService(port, undefined, {
		now: () => {
			throw new Error('clock boom')
		},
		fetch: async () => {
			throw new Error('no fetch expected')
		}
	})
	await assert.rejects(
		() => media.refreshMediaConn(),
		(err) => err instanceof KernelError && err.code === 'service/clock-failed' && err.context.reason === 'clock boom'
	)
})

test('HB-676 add. 8: a throwing injected clock surfaces as runtime/recent-store-clock-failed from RecentMessageStore', () => {
	const throwing = new RecentMessageStore({
		now: () => {
			throw new Error('clock boom')
		}
	})
	assert.throws(
		() => throwing.remember({ id: 'M1', chatId: PEER, content: { text: 'x' } }),
		(err) => err instanceof KernelError && err.code === 'runtime/recent-store-clock-failed' && err.context.reason === 'clock boom'
	)

	// The get() site: the clock works for remember and throws
	// inside get(). Batch 3.0.24 item 101 (HB-676 addendum 119)
	// made remember prune on its single storedAt reading, so
	// remember now spends one call and get() is the second —
	// the clock-failed verdict asserted below is unchanged.
	let calls = 0
	const lateThrowing = new RecentMessageStore({
		now: () => {
			calls += 1
			if (calls >= 2) {
				throw new Error('clock boom')
			}

			return 1_000_000
		}
	})
	lateThrowing.remember({ id: 'M1', chatId: PEER, content: { text: 'x' } })
	assert.throws(() => lateThrowing.get(PEER, 'M1'), hasCode('runtime/recent-store-clock-failed'))
})

test('HB-676 add. 8 control: a healthy clock keeps the media cache and the recent store working', async () => {
	const port = makeMediaPort(() => mediaConnResult(['m1.example']))
	const media = new MediaService(port, undefined, { now: () => 1_000_000, fetch: async () => {
		throw new Error('no fetch expected')
	} })
	const conn = await media.refreshMediaConn()
	assert.equal(conn.hosts[0].hostname, 'm1.example')
	await media.refreshMediaConn()
	assert.equal(port.queries.length, 1, 'the second refresh is served from the fresh cache')

	const store = new RecentMessageStore({ now: () => 1_000_000 })
	const message = { id: 'M1', chatId: PEER, content: { text: 'x' } }
	store.remember(message)
	// HB-1004 addendum 8: the store keeps and returns copies,
	// never the caller's live object.
	assert.deepEqual(store.get(PEER, 'M1'), message)
	assert.notEqual(store.get(PEER, 'M1'), message)
})

test('HB-676 add. 12: a non-function injected fetch is refused at construction', () => {
	const port = makeMediaPort(() => mediaConnResult(['m1.example']))
	assert.throws(() => new MediaService(port, undefined, { fetch: 'fetch' }), hasCode('service/invalid-request'))
	assert.throws(() => new MediaService(port, undefined, { fetch: 42 }), hasCode('service/invalid-request'))
	assert.ok(new MediaService(port, undefined, { fetch: async () => {} }))
	assert.ok(new MediaService(port, undefined, {}))
})

// ---- HB-676 addendum 11 -------------------------------------------------------------

const BATCH_DATA_PATHS = [
	'xwa2_newsletter_join_v2',
	'xwa2_newsletter_leave_v2',
	'xwa2_newsletter_mute_v2',
	'xwa2_newsletter_unmute_v2',
	'xwa2_newsletter_delete_v2'
]
const makeNewsletterPort = () => {
	let queries = 0
	const port = {
		query: async () => {
			queries += 1
			const data = {}
			for (const path of BATCH_DATA_PATHS) {
				data[path] = {}
			}

			return {
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }]
			}
		},
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => undefined,
		signal: undefined,
		identity: undefined
	}
	return { port, queries: () => queries }
}
const CHANNEL_A = '111@newsletter'
const CHANNEL_B = '222@newsletter'
const CHANNEL_C = '333@newsletter'

test('HB-676 add. 11: a non-function batch sleep is refused at the head and sends no query', async () => {
	const fake = makeNewsletterPort()
	const newsletter = new NewsletterService(fake.port)
	await assert.rejects(
		() => newsletter.newsletterBatchAction('follow', [CHANNEL_A, CHANNEL_B], { delayMs: 5, sleep: 'fast' }),
		hasCode('service/invalid-request')
	)
	assert.equal(fake.queries(), 0)
})

test('HB-676 add. 11: a throwing batch sleep becomes the next channel outcome — the batch is not aborted', async () => {
	const fake = makeNewsletterPort()
	const newsletter = new NewsletterService(fake.port)
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL_A, CHANNEL_B], {
		delayMs: 5,
		sleep: async () => {
			throw new Error('boom-sleep')
		}
	})
	assert.deepEqual(outcomes, [
		{ jid: CHANNEL_A, ok: true },
		{ jid: CHANNEL_B, ok: false, errorCode: 'service/batch-sleep-failed' }
	])
	assert.equal(fake.queries(), 1, 'only the first channel was queried; the failed gap is reported, not thrown')
})

test('HB-676 add. 11: a rejecting batch sleep fails every later gap the same way and still returns all outcomes', async () => {
	const fake = makeNewsletterPort()
	const newsletter = new NewsletterService(fake.port)
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL_A, CHANNEL_B, CHANNEL_C], {
		delayMs: 5,
		sleep: async () => {
			throw new Error('boom-sleep')
		}
	})
	assert.deepEqual(outcomes, [
		{ jid: CHANNEL_A, ok: true },
		{ jid: CHANNEL_B, ok: false, errorCode: 'service/batch-sleep-failed' },
		{ jid: CHANNEL_C, ok: false, errorCode: 'service/batch-sleep-failed' }
	])
	assert.equal(fake.queries(), 1)
})

test('HB-676 add. 11 control: a healthy batch sleep paces the batch and every channel succeeds', async () => {
	const fake = makeNewsletterPort()
	const newsletter = new NewsletterService(fake.port)
	let sleepCalls = 0
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL_A, CHANNEL_B], {
		delayMs: 5,
		sleep: async () => {
			sleepCalls += 1
		}
	})
	assert.deepEqual(outcomes, [
		{ jid: CHANNEL_A, ok: true },
		{ jid: CHANNEL_B, ok: true }
	])
	assert.equal(sleepCalls, 1)
	assert.equal(fake.queries(), 2)
})
