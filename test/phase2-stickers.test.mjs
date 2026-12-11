// Fase 2, D-1481-E/F/G: status/music stickers + host allowlist,
// voice wake-phrase, HTML-app validation + multiplayer prelude.
//
// Recon-1481 records, for E, constructor NAMES plus an
// isMusicHostAllowed allowlist check — no carrier field, no layout,
// no allowlist contents. The honest surface is therefore: inputs
// validated with structured content/* errors, then a per-constructor
// DEFERRED refusal; and a real, fail-closed allowlist predicate that
// parses the URL first and matches only the parsed hostname against
// a caller-supplied allowlist (no recorded default exists).
//
// For F, matching is pure local logic and is built for real; speech
// recognition exists only through an injected port (fake in tests).
//
// For G, the recorded numbers are enforced: ceiling 1048576 bytes is
// a structured rejection, budget 983040 bytes is a reported
// withinBudget flag. Guard enforcement semantics and the multiplayer
// wss transport are DEFERRED per facet and named as such.
//
// Golden-vector note: there are deliberately NO golden vectors here
// or in spec/catalog-fragments/p2-stickers.md — a hex vector for an
// unrecorded shape would be fabricated.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	buildChannelSticker,
	buildLinkSticker,
	buildLocationSticker,
	buildMessageSticker,
	buildMusicAllowlist,
	buildMusicMessage,
	buildMusicSticker,
	isDeferredStickerConstructor,
	isMusicHostAllowed,
	listDeferredStickerConstructors,
	MAX_MUSIC_ALLOWED_HOSTS,
	parseMusicUrlHost,
	STICKER_CONSTRUCTOR_DEFERRED_REASON
} from '../dist/esm/services/status-stickers.js'
import {
	bindVoiceRecognition,
	matchVoiceWakePhrase,
	normalizeWakeText,
	VoiceWakePhraseStore,
	MAX_VOICE_WAKE_PHRASE_LENGTH,
	MAX_VOICE_WAKE_SCOPES,
	VOICE_RECOGNITION_DEFERRED_REASON
} from '../dist/esm/services/voice-wake.js'
import {
	buildMultiplayerPrelude,
	HTML_APP_BUDGET_BYTES,
	HTML_APP_CEILING_BYTES,
	HTML_APP_GUARD_DEFERRED_REASON,
	multiplayerReconnectDelayMs,
	MULTIPLAYER_RECONNECT_INITIAL_MS,
	MULTIPLAYER_RECONNECT_MAX_MS,
	MULTIPLAYER_TRANSPORT_DEFERRED_REASON,
	validateHtmlApp
} from '../dist/esm/services/html-app.js'

const caught = (fn) => {
	try {
		fn()
	} catch (error) {
		return error
	}

	assert.fail('expected the call to throw')
}

const structured = (fn, code) => {
	const error = caught(fn)
	assert.ok(error instanceof KernelError, `expected a KernelError, got ${error}`)
	assert.ok(!(error instanceof TypeError), 'must not be a raw TypeError')
	assert.equal(error.code, code)
	return error
}

// ---------- D-1481-E: deferred registry ----------

test('E: deferred registry lists one entry per constructor', () => {
	const list = listDeferredStickerConstructors()
	assert.deepEqual(
		list.map((entry) => entry.kind),
		['music-message', 'music-sticker', 'channel-sticker', 'link-sticker', 'location-sticker', 'message-sticker']
	)
	for (const entry of list) {
		assert.equal(entry.status, 'deferred')
		assert.equal(entry.reason, STICKER_CONSTRUCTOR_DEFERRED_REASON)
		assert.ok(isDeferredStickerConstructor(entry.kind))
	}

	assert.equal(isDeferredStickerConstructor('sticker'), false)
})

const VALID_TRACK = { title: 'Lagu Senja', artist: 'Penyanyi', url: 'https://music.example.test/track/1', durationSeconds: 187 }

const BUILDERS = {
	'music-message': () => buildMusicMessage(VALID_TRACK),
	'music-sticker': () => buildMusicSticker({ stickerRef: 'stk-1', music: VALID_TRACK }),
	'channel-sticker': () => buildChannelSticker({ stickerRef: 'stk-1', channelId: '120363001@newsletter' }),
	'link-sticker': () => buildLinkSticker({ stickerRef: 'stk-1', url: 'https://example.test/page' }),
	'location-sticker': () => buildLocationSticker({ stickerRef: 'stk-1', latitude: -6.2, longitude: 106.8, name: 'Jakarta' }),
	'message-sticker': () => buildMessageSticker({ stickerRef: 'stk-1', messageKey: { chat: '628111@s.whatsapp.net', id: 'MSG1', fromMe: true } })
}

test('E: every valid constructor input is refused DEFERRED, naming its own constructor', () => {
	for (const [kind, build] of Object.entries(BUILDERS)) {
		const error = structured(build, 'content/sticker-constructor-deferred')
		assert.equal(error.context.constructor, kind)
	}
})

test('E: malformed inputs are rejected structured before the deferred refusal', () => {
	structured(() => buildMusicMessage(null), 'content/sticker-invalid-input')
	structured(() => buildMusicMessage({ title: '', url: 'https://music.example.test/x' }), 'content/sticker-invalid-input')
	structured(() => buildMusicMessage({ title: 'T', url: 'https://music.example.test/x', durationSeconds: -1 }), 'content/sticker-invalid-input')
	structured(() => buildMusicMessage({ title: 'T', url: 'https://music.example.test/x', durationSeconds: 1.5 }), 'content/sticker-invalid-input')
	structured(() => buildMusicSticker({ stickerRef: 's', music: { title: 'T' } }), 'content/sticker-invalid-input')
	structured(() => buildChannelSticker({ stickerRef: 's', channelId: '' }), 'content/sticker-invalid-input')
	structured(() => buildLinkSticker({ stickerRef: 's', url: 'not a url' }), 'content/music-invalid-url')
	structured(() => buildLocationSticker({ stickerRef: 's', latitude: 91, longitude: 0 }), 'content/sticker-invalid-input')
	structured(() => buildLocationSticker({ stickerRef: 's', latitude: 0, longitude: Number.NaN }), 'content/sticker-invalid-input')
	structured(() => buildMessageSticker({ stickerRef: 's', messageKey: { chat: '', id: 'X' } }), 'content/sticker-invalid-input')
	structured(() => buildMessageSticker({ stickerRef: 's', messageKey: { chat: 'c@s.whatsapp.net', id: 'X', fromMe: 'yes' } }), 'content/sticker-invalid-input')
})

// ---------- D-1481-E: host allowlist ----------

test('E: allowlist is fail-closed without a caller-supplied list', () => {
	assert.equal(isMusicHostAllowed('https://music.example.test/track/1'), false)
	assert.equal(isMusicHostAllowed('https://music.example.test/track/1', []), false)
})

test('E: allowlist matches the parsed hostname exactly or as a subdomain', () => {
	const allow = ['example.test']
	assert.equal(isMusicHostAllowed('https://example.test/a', allow), true)
	assert.equal(isMusicHostAllowed('https://music.example.test/a', allow), true)
	assert.equal(isMusicHostAllowed('https://deep.music.example.test/a', allow), true)
	assert.equal(isMusicHostAllowed('https://evil-example.test/a', allow), false)
	assert.equal(isMusicHostAllowed('https://example.test.evil.test/a', allow), false)
})

test('E: parse-first discipline — a string ending in an allowed suffix but parsing elsewhere is refused', () => {
	const allow = ['example.test']
	// The raw string ends with an allowlisted-looking tail, but the
	// URL parse reaches attacker.test (fragment/userinfo tricks).
	assert.equal(isMusicHostAllowed('https://attacker.test/#@example.test', allow), false)
	assert.equal(isMusicHostAllowed('https://example.test@attacker.test/a', allow), false)
	assert.equal(parseMusicUrlHost('https://music.example.test/a?x=1'), 'music.example.test')
	// HB-878 add. 7: a non-default port is refused, not parsed away.
	assert.equal(isMusicHostAllowed('https://music.example.test:8443/a', allow), false)
	structured(() => parseMusicUrlHost('https://music.example.test:8443/a?x=1'), 'content/music-invalid-url')
})

test('E: non-https, credentialed, and malformed urls are not allowed and parse-rejected structured', () => {
	const allow = ['example.test']
	assert.equal(isMusicHostAllowed('http://example.test/a', allow), false)
	assert.equal(isMusicHostAllowed('https://user:pass@example.test/a', allow), false)
	assert.equal(isMusicHostAllowed('::not a url::', allow), false)
	assert.equal(isMusicHostAllowed(42, allow), false)
	structured(() => parseMusicUrlHost('http://example.test/a'), 'content/music-invalid-url')
	structured(() => parseMusicUrlHost('https://user@example.test/a'), 'content/music-invalid-url')
	structured(() => parseMusicUrlHost(''), 'content/music-invalid-url')
})

test('E: allowlist entries are plain hostnames, built parse-first, capped and deduplicated', () => {
	assert.deepEqual(buildMusicAllowlist(['EXAMPLE.test', 'example.test', 'music.example.test']), ['example.test', 'music.example.test'])
	structured(() => buildMusicAllowlist(['example.test#@evil.test']), 'content/music-invalid-allowlist')
	structured(() => buildMusicAllowlist(['example.test:8080']), 'content/music-invalid-allowlist')
	structured(() => buildMusicAllowlist(['example.test/path']), 'content/music-invalid-allowlist')
	structured(() => buildMusicAllowlist([]), 'content/music-invalid-allowlist')
	structured(
		() => buildMusicAllowlist(Array.from({ length: MAX_MUSIC_ALLOWED_HOSTS + 1 }, (_, i) => `h${i}.example.test`)),
		'content/music-invalid-allowlist'
	)
	// A malformed allowlist makes the predicate fail closed, not throw.
	assert.equal(isMusicHostAllowed('https://example.test/a', ['example.test#@evil.test']), false)
})

test('E: a builder with a supplied allowlist rejects an outside host structured, before deferral', () => {
	structured(() => buildMusicMessage(VALID_TRACK, { allowedHosts: ['other.test'] }), 'content/music-host-not-allowed')
	const error = structured(() => buildMusicMessage(VALID_TRACK, { allowedHosts: ['example.test'] }), 'content/sticker-constructor-deferred')
	assert.equal(error.context.constructor, 'music-message')
})

// ---------- D-1481-F: wake-phrase matching ----------

test('F: normalisation folds case, punctuation, and whitespace on both sides', () => {
	assert.equal(normalizeWakeText('  Halo,   AUNU! '), 'halo aunu')
	assert.deepEqual(matchVoiceWakePhrase('Halo Aunu, apa kabar?', 'halo aunu'), {
		phrase: 'halo aunu',
		remainder: 'apa kabar',
		transcript: 'halo aunu apa kabar'
	})
})

test('F: exact phrase matches with an empty remainder; word boundary is required', () => {
	assert.deepEqual(matchVoiceWakePhrase('bangun', 'Bangun'), { phrase: 'Bangun', remainder: '', transcript: 'bangun' })
	assert.equal(matchVoiceWakePhrase('halogen menyala', 'halo'), null)
	assert.equal(matchVoiceWakePhrase('tidak ada frasa di sini', 'halo aunu'), null)
	assert.equal(matchVoiceWakePhrase('   ', 'halo'), null)
})

test('F: malformed phrases and transcripts are structured rejections', () => {
	structured(() => matchVoiceWakePhrase('halo', ''), 'voice/invalid-input')
	structured(() => matchVoiceWakePhrase('halo', '!!!'), 'voice/invalid-input')
	structured(() => matchVoiceWakePhrase(42, 'halo'), 'voice/invalid-input')
	structured(() => matchVoiceWakePhrase('', 'halo'), 'voice/invalid-input')
})

test('F: store set/get/remove per scope, with caps enforced', () => {
	const store = new VoiceWakePhraseStore()
	assert.equal(store.getVoiceWakePhrase('chat-1'), undefined)
	assert.equal(store.removeVoiceWakePhrase('chat-1'), false)
	store.setVoiceWakePhrase('chat-1', 'halo aunu')
	assert.equal(store.getVoiceWakePhrase('chat-1'), 'halo aunu')
	assert.equal(store.size, 1)
	assert.equal(store.match('chat-1', 'Halo Aunu, tolong')?.remainder, 'tolong')
	assert.equal(store.match('chat-2', 'halo aunu tolong'), null)
	assert.equal(store.removeVoiceWakePhrase('chat-1'), true)
	assert.equal(store.getVoiceWakePhrase('chat-1'), undefined)
	structured(() => store.setVoiceWakePhrase('', 'halo'), 'voice/invalid-input')
	structured(() => store.setVoiceWakePhrase('chat-1', 'x'.repeat(MAX_VOICE_WAKE_PHRASE_LENGTH + 1)), 'voice/invalid-input')
	structured(() => store.setVoiceWakePhrase('chat-1', '!!!'), 'voice/invalid-input')

	const full = new VoiceWakePhraseStore()
	for (let i = 0; i < MAX_VOICE_WAKE_SCOPES; i += 1) {
		full.setVoiceWakePhrase(`scope-${i}`, 'halo')
	}

	structured(() => full.setVoiceWakePhrase('one-too-many', 'halo'), 'voice/too-many-scopes')
	// Replacing an existing scope still works at the cap.
	full.setVoiceWakePhrase('scope-0', 'bangun')
	assert.equal(full.getVoiceWakePhrase('scope-0'), 'bangun')
	full.dispose()
	assert.equal(full.size, 0)
})

test('F: binding fires onWake only on a match, follows phrase changes, and disposes to zero subscriptions', () => {
	const store = new VoiceWakePhraseStore()
	store.setVoiceWakePhrase('room', 'halo aunu')
	let handler
	let subscriptions = 0
	const port = {
		subscribe: (fn) => {
			handler = fn
			subscriptions += 1
			return () => {
				subscriptions -= 1
			}
		}
	}
	const wakes = []
	const invalid = []
	const binding = bindVoiceRecognition(port, {
		scope: 'room',
		store,
		onWake: (match) => wakes.push(match),
		onInvalidTranscript: (value) => invalid.push(value)
	})
	assert.equal(binding.active, true)
	assert.equal(subscriptions, 1)
	handler('selamat pagi semua')
	handler('Halo Aunu, putar musik')
	assert.equal(wakes.length, 1)
	assert.equal(wakes[0].remainder, 'putar musik')
	handler(42)
	assert.deepEqual(invalid, [42])
	// Phrase removed after binding: the next transcript no longer wakes.
	store.removeVoiceWakePhrase('room')
	handler('halo aunu putar musik')
	assert.equal(wakes.length, 1)
	binding.dispose()
	assert.equal(binding.active, false)
	assert.equal(subscriptions, 0)
	binding.dispose()
	assert.equal(subscriptions, 0)
	handler('halo aunu')
	assert.equal(wakes.length, 1)
})

test('F: binding refuses a port without subscribe and a subscribe that returns no unsubscribe', () => {
	const store = new VoiceWakePhraseStore()
	const error = structured(() => bindVoiceRecognition(null, { scope: 's', store, onWake: () => {} }), 'voice/invalid-port')
	assert.match(error.message, /caller-injected port/)
	assert.ok(VOICE_RECOGNITION_DEFERRED_REASON.includes('D-1481-F'))
	structured(() => bindVoiceRecognition({ subscribe: () => 42 }, { scope: 's', store, onWake: () => {} }), 'voice/invalid-port')
	structured(() => bindVoiceRecognition({ subscribe: () => () => {} }, { scope: 's', store: {}, onWake: () => {} }), 'voice/invalid-input')
	structured(() => bindVoiceRecognition({ subscribe: () => () => {} }, { scope: '', store, onWake: () => {} }), 'voice/invalid-input')
})

// ---------- D-1481-G: HTML-app validation ----------

test('G: recorded thresholds are 983040 (budget) and 1048576 (ceiling)', () => {
	assert.equal(HTML_APP_BUDGET_BYTES, 983040)
	assert.equal(HTML_APP_CEILING_BYTES, 1048576)
})

test('G: a small app validates within budget and names the deferred guards', () => {
	const result = validateHtmlApp({ html: '<html><body>halo</body></html>', visibility: 'private', storage: { persistent: true, quotaBytes: 4096 } })
	assert.equal(result.sizeBytes, 30)
	assert.equal(result.withinBudget, true)
	assert.equal(result.visibility, 'private')
	assert.equal(result.storageQuotaBytes, 4096)
	assert.deepEqual(result.deferredGuards, ['visibility', 'storage'])
	assert.equal(result.deferredReason, HTML_APP_GUARD_DEFERRED_REASON)
})

test('G: size is measured in UTF-8 bytes, and bytes input is accepted', () => {
	// 'é' is 2 UTF-8 bytes.
	assert.equal(validateHtmlApp({ html: 'é' }).sizeBytes, 2)
	assert.equal(validateHtmlApp({ html: new Uint8Array([60, 62]) }).sizeBytes, 2)
	structured(() => validateHtmlApp({ html: '' }), 'htmlapp/invalid-input')
	structured(() => validateHtmlApp({ html: 42 }), 'htmlapp/invalid-input')
	structured(() => validateHtmlApp(null), 'htmlapp/invalid-input')
})

test('G: exactly at budget is within budget; one byte over is accepted with withinBudget=false', () => {
	const atBudget = validateHtmlApp({ html: 'a'.repeat(HTML_APP_BUDGET_BYTES) })
	assert.equal(atBudget.sizeBytes, HTML_APP_BUDGET_BYTES)
	assert.equal(atBudget.withinBudget, true)
	const overBudget = validateHtmlApp({ html: 'a'.repeat(HTML_APP_BUDGET_BYTES + 1) })
	assert.equal(overBudget.withinBudget, false)
	const atCeiling = validateHtmlApp({ html: 'a'.repeat(HTML_APP_CEILING_BYTES) })
	assert.equal(atCeiling.withinBudget, false)
})

test('G: one byte over the ceiling is a structured rejection, not a truncation', () => {
	const error = structured(() => validateHtmlApp({ html: 'a'.repeat(HTML_APP_CEILING_BYTES + 1) }), 'htmlapp/size-ceiling-exceeded')
	assert.equal(error.context.sizeBytes, HTML_APP_CEILING_BYTES + 1)
	assert.equal(error.context.ceilingBytes, HTML_APP_CEILING_BYTES)
})

test('G: visibility and storage declarations are shape-validated; storage quota is sanitized against the ceiling', () => {
	structured(() => validateHtmlApp({ html: '<p>x</p>', visibility: 'friends-only' }), 'htmlapp/invalid-input')
	structured(() => validateHtmlApp({ html: '<p>x</p>', storage: { persistent: 'yes' } }), 'htmlapp/invalid-input')
	structured(() => validateHtmlApp({ html: '<p>x</p>', storage: { persistent: true, quotaBytes: -1 } }), 'htmlapp/invalid-input')
	structured(() => validateHtmlApp({ html: '<p>x</p>', storage: { persistent: true, quotaBytes: 1.5 } }), 'htmlapp/invalid-input')
	structured(() => validateHtmlApp({ html: '<p>x</p>', storage: { persistent: true, quotaBytes: HTML_APP_CEILING_BYTES + 1 } }), 'htmlapp/invalid-input')
	assert.equal(validateHtmlApp({ html: '<p>x</p>', storage: { persistent: false } }).storageQuotaBytes, undefined)
})

// ---------- D-1481-G: multiplayer prelude ----------

test('G: reconnect schedule doubles from 500 ms and clamps at 30000 ms; attempts are sanitized', () => {
	assert.equal(MULTIPLAYER_RECONNECT_INITIAL_MS, 500)
	assert.equal(MULTIPLAYER_RECONNECT_MAX_MS, 30000)
	assert.equal(multiplayerReconnectDelayMs(0), 500)
	assert.equal(multiplayerReconnectDelayMs(1), 1000)
	assert.equal(multiplayerReconnectDelayMs(5), 16000)
	assert.equal(multiplayerReconnectDelayMs(6), 30000)
	assert.equal(multiplayerReconnectDelayMs(20), 30000)
	structured(() => multiplayerReconnectDelayMs(-1), 'htmlapp/invalid-input')
	structured(() => multiplayerReconnectDelayMs(21), 'htmlapp/invalid-input')
	structured(() => multiplayerReconnectDelayMs(1.5), 'htmlapp/invalid-input')
	structured(() => multiplayerReconnectDelayMs(Number.NaN), 'htmlapp/invalid-input')
})

test('G: prelude validates room, seat, and a parse-first wss url; transport is named deferred', () => {
	const prelude = buildMultiplayerPrelude({ roomId: 'room-7', seat: 3, url: 'wss://play.example.test/room-7' })
	assert.equal(prelude.kind, 'html-multiplayer-prelude')
	assert.equal(prelude.roomId, 'room-7')
	assert.equal(prelude.seat, 3)
	assert.equal(prelude.hostname, 'play.example.test')
	assert.equal(prelude.url, 'wss://play.example.test/room-7')
	assert.deepEqual(prelude.reconnect, { initialDelayMs: 500, maxDelayMs: 30000 })
	assert.equal(prelude.deferredTransport, MULTIPLAYER_TRANSPORT_DEFERRED_REASON)
	const noSeat = buildMultiplayerPrelude({ roomId: 'room-7', url: 'wss://play.example.test/r' })
	assert.equal(noSeat.seat, undefined)
})

test('G: prelude rejects non-wss, credentialed, and malformed urls and bad seats', () => {
	structured(() => buildMultiplayerPrelude({ roomId: 'r', url: 'https://play.example.test/r' }), 'htmlapp/invalid-input')
	structured(() => buildMultiplayerPrelude({ roomId: 'r', url: 'ws://play.example.test/r' }), 'htmlapp/invalid-input')
	structured(() => buildMultiplayerPrelude({ roomId: 'r', url: 'wss://user:pass@play.example.test/r' }), 'htmlapp/invalid-input')
	structured(() => buildMultiplayerPrelude({ roomId: 'r', url: '::nope::' }), 'htmlapp/invalid-input')
	structured(() => buildMultiplayerPrelude({ roomId: '', url: 'wss://play.example.test/r' }), 'htmlapp/invalid-input')
	structured(() => buildMultiplayerPrelude({ roomId: 'r', seat: -1, url: 'wss://play.example.test/r' }), 'htmlapp/invalid-input')
	structured(() => buildMultiplayerPrelude({ roomId: 'r', seat: 1024, url: 'wss://play.example.test/r' }), 'htmlapp/invalid-input')
	structured(() => buildMultiplayerPrelude(null), 'htmlapp/invalid-input')
})

// ---------- fragment honesty ----------

test('fragment records the recorded facts and the deferred facets for E, F, and G', () => {
	const fragment = readFileSync(new URL('../spec/catalog-fragments/p2-stickers.md', import.meta.url), 'utf8')
	for (const needle of ['D-1481-E', 'D-1481-F', 'D-1481-G', 'isMusicHostAllowed', 'matchVoiceWakePhrase', '960 KB', '1 MB', 'DEFERRED']) {
		assert.ok(fragment.includes(needle), `fragment must mention ${needle}`)
	}
})
