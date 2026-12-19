// fix1436 (HB-795 addendum 90): group history sharing
// had no sender surface at all. The recorded halves now
// allocate locally: selection (100 max / 30 days,
// shareable only, deduped), the out-of-window pinned
// ride-along, poll add-option lists, zlib compression,
// and the retry authorization (recipient or own device
// only). The bundle wire itself stays deferred — its
// proto fields, reporting node and token derivation are
// unrecorded. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	GROUP_HISTORY_WINDOW_MS,
	authorizeGroupHistoryRetry,
	buildGroupHistoryBundle,
	buildPollAddOptionLists,
	compressGroupHistory,
	decompressGroupHistory,
	selectGroupHistoryMessages,
	selectOutOfWindowPinnedMessages
} from '../dist/esm/services/group-history.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000
const MEMBER = '628222@s.whatsapp.net'

const candidate = (overrides = {}) => ({
	id: 'M1',
	participant: MEMBER,
	fromMe: false,
	timestampMs: NOW - DAY,
	content: { text: 'halo' },
	...overrides
})

test('fix1436: selection keeps shareable in-window messages, deduped and capped', () => {
	const many = Array.from({ length: 150 }, (_, i) => candidate({ id: `M${i}`, timestampMs: NOW - DAY + i }))
	const selected = selectGroupHistoryMessages(
		[
			...many,
			candidate({ id: 'M149', timestampMs: NOW - DAY + 149 }), // duplicate of the last
			candidate({ id: 'OLD', timestampMs: NOW - GROUP_HISTORY_WINDOW_MS - 1 }),
			candidate({ id: 'ERR', error: true }),
			candidate({ id: 'EXP', expiresAtMs: NOW - 1 }),
			candidate({ id: 'REACT', content: { reaction: { key: { chat: '120363000000000000@g.us', id: 'M1', fromMe: false }, text: 'ok' } } }),
			candidate({ id: 'GS', content: { extendedText: { text: 'status', groupStatus: true } } }),
			candidate({ id: 'VO', content: { image: { url: 'https://mmg.whatsapp.net/v/x.enc', mediaKey: new Uint8Array(32), fileEncSha256: new Uint8Array(32), fileSha256: new Uint8Array(32), fileLength: 1, mimetype: 'image/jpeg', viewOnce: true } } })
		],
		NOW
	)
	assert.equal(selected.length, 100, 'the recorded cap keeps the newest 100')
	assert.equal(selected[0].id, 'M50')
	assert.equal(selected.at(-1).id, 'M149')
	const ids = new Set(selected.map((entry) => entry.id))
	for (const excluded of ['OLD', 'ERR', 'EXP', 'REACT', 'GS', 'VO']) {
		assert.ok(!ids.has(excluded), `${excluded} never shares`)
	}
})

test('fix1436: the pinned ride-along takes at most one non-media out-of-window pin', () => {
	const pinned = selectOutOfWindowPinnedMessages(
		[
			candidate({ id: 'PIN-OLD', pinned: true, timestampMs: NOW - 40 * DAY }),
			candidate({ id: 'PIN-NEWER', pinned: true, timestampMs: NOW - 35 * DAY }),
			candidate({
				id: 'PIN-MEDIA',
				pinned: true,
				timestampMs: NOW - 32 * DAY,
				content: { image: { url: 'https://mmg.whatsapp.net/v/x.enc', mediaKey: new Uint8Array(32), fileEncSha256: new Uint8Array(32), fileSha256: new Uint8Array(32), fileLength: 1, mimetype: 'image/jpeg' } }
			}),
			candidate({ id: 'PIN-IN', pinned: true, timestampMs: NOW - DAY }),
			candidate({ id: 'PLAIN', timestampMs: NOW - 40 * DAY })
		],
		NOW
	)
	assert.deepEqual(pinned.map((entry) => entry.id), ['PIN-NEWER'])
})

test('fix1436: poll add-option lists name each selected poll once', () => {
	const lists = buildPollAddOptionLists([
		candidate({ id: 'P1', content: { pollCreation: { name: 'Makan?', options: ['Nasi', 'Mie', 'Nasi'] } } }),
		candidate({ id: 'T1', content: { text: 'bukan poll' } })
	])
	assert.deepEqual(lists, [{ pollMessageId: 'P1', name: 'Makan?', options: ['Nasi', 'Mie'] }])
})

test('fix1436: zlib compression round-trips and corrupt bytes refuse', () => {
	const payload = new TextEncoder().encode('riwayat grup '.repeat(50))
	const compressed = compressGroupHistory(payload)
	assert.equal(compressed[0], 0x78, 'RFC 1950 zlib header')
	assert.deepEqual(decompressGroupHistory(compressed), payload)
	assert.throws(() => decompressGroupHistory(new Uint8Array([1, 2, 3])), hasCode('group-history/decompress-failed'))
	assert.throws(() => compressGroupHistory(new Uint8Array(0)), hasCode('group-history/invalid-input'))
})

test('fix1436: retry authorization serves only the recipient or an own device', () => {
	const alternatesOf = (jid) => (jid === MEMBER ? ['628222@lid'] : jid === '628222@lid' ? [MEMBER] : [])
	const base = { bundleRecipient: MEMBER, ownId: '628111@s.whatsapp.net', ownLid: '628111@lid', alternatesOf }
	assert.equal(authorizeGroupHistoryRetry({ ...base, requester: MEMBER }), true)
	assert.equal(authorizeGroupHistoryRetry({ ...base, requester: '628222@lid' }), true, 'the recipient LID alternate counts')
	assert.equal(authorizeGroupHistoryRetry({ ...base, requester: '628222@hosted' }), true, 'the hosted spelling folds')
	assert.equal(authorizeGroupHistoryRetry({ ...base, requester: '628111@s.whatsapp.net' }), true, 'an own device counts')
	assert.equal(authorizeGroupHistoryRetry({ ...base, requester: '628111@lid' }), true)
	assert.equal(authorizeGroupHistoryRetry({ ...base, requester: '628333@s.whatsapp.net' }), false, 'a third member is refused')
	assert.equal(authorizeGroupHistoryRetry({ bundleRecipient: MEMBER, requester: '' }), false)
})

test('fix1436: the bundle wire refuses deferred, naming the missing shapes', () => {
	assert.throws(
		() => buildGroupHistoryBundle(),
		(err) => hasCode('group-history/deferred-wire-shape')(err) && err.context?.missing?.includes('reporting-token')
	)
	assert.throws(() => selectGroupHistoryMessages([{ id: 42 }], NOW), hasCode('group-history/invalid-input'))
})
