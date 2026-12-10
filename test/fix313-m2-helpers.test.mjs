// fix313-m2-helpers.test.mjs — ergonomic-helper regression tests
// (phase "helpers on every feature", group M2):
// - PollManager.encryptVoteForPoll / ingestVoteByOptions: option-NAME
//   based voting over the recorded hash-based operations.
// - ScheduledMessageRegistry.dueEntries: cross-chat due enumeration.
// - resendTargetForDeleted: validated (chat, content) restore pair
//   for anti-delete handlers.
// Each helper is covered for its structured refusals and its happy
// path against fake deps only — no network, no wire invention.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { resendTargetForDeleted } from '../dist/esm/services/anti-delete.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { ScheduledMessageRegistry, generateRevealKey } from '../dist/esm/services/scheduled.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const GID = '120363001@g.us'
const JID = '628111@s.whatsapp.net'
const CREATOR = '628222@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)

// ---- PollManager name-based vote helpers --------------------------------------

const makePolls = () => {
	const polls = new PollManager({})
	polls.registerPoll({ id: 'P1', chatId: GID, name: 'Lunch?', options: ['A', 'B', 'C'], secret: SECRET, creatorJid: CREATOR })
	return polls
}

test('encryptVoteForPoll: happy path round-trips through decryptVote with name-mapped hashes', () => {
	const polls = makePolls()
	const enc = polls.encryptVoteForPoll('P1', JID, ['B', 'A'])
	const hashes = polls.decryptVote(enc, 'P1', JID)
	assert.deepEqual(new Set(hashes), new Set([sha256HexOf('A'), sha256HexOf('B')]))
})

test('encryptVoteForPoll: refusals are structured (unknown poll, unknown option, bad voter, missing secret/creator)', () => {
	const polls = makePolls()
	assert.throws(() => polls.encryptVoteForPoll('NOPE', JID, ['A']), hasCode('messages/poll-not-found'))
	assert.throws(() => polls.encryptVoteForPoll('P1', JID, ['Z']), hasCode('messages/invalid-vote'))
	assert.throws(() => polls.encryptVoteForPoll('P1', '', ['A']), hasCode('messages/invalid-vote'))
	assert.throws(() => polls.encryptVoteForPoll('P1', JID, 'A'), hasCode('messages/invalid-vote'))
	assert.throws(() => polls.encryptVoteForPoll('', JID, ['A']), hasCode('messages/invalid-vote'))

	const bare = new PollManager({})
	bare.registerPoll({ id: 'P2', chatId: GID, name: 'N', options: ['A'] })
	assert.throws(() => bare.encryptVoteForPoll('P2', JID, ['A']), hasCode('messages/poll-secret-missing'))
	bare.registerPoll({ id: 'P3', chatId: GID, name: 'N', options: ['A'], secret: SECRET })
	assert.throws(() => bare.encryptVoteForPoll('P3', JID, ['A']), hasCode('messages/poll-creator-missing'))
})

test('ingestVoteByOptions: happy path aggregates by name and a duplicated name counts once', () => {
	const polls = makePolls()
	polls.ingestVoteByOptions({ pollId: 'P1', voter: JID, selectedOptions: ['A', 'A', 'B'] })
	const results = polls.getResults('P1')
	assert.equal(results.counts.A, 1)
	assert.equal(results.counts.B, 1)
	assert.equal(results.counts.C, 0)
	assert.equal(results.totalVoters, 1)
	assert.equal(results.unknown, 0)
})

test('ingestVoteByOptions: refusals are structured (unknown poll, unknown option, bad shapes)', () => {
	const polls = makePolls()
	assert.throws(() => polls.ingestVoteByOptions({ pollId: 'NOPE', voter: JID, selectedOptions: ['A'] }), hasCode('messages/poll-not-found'))
	assert.throws(() => polls.ingestVoteByOptions({ pollId: 'P1', voter: JID, selectedOptions: ['Z'] }), hasCode('messages/invalid-vote'))
	assert.throws(() => polls.ingestVoteByOptions({ pollId: 'P1', voter: JID, selectedOptions: 'A' }), hasCode('messages/invalid-vote'))
	assert.throws(() => polls.ingestVoteByOptions(null), hasCode('messages/invalid-vote'))
	assert.equal(polls.getResults('P1').totalVoters, 0)
})

// ---- ScheduledMessageRegistry.dueEntries ---------------------------------------

const NOW = 1_700_000_000
const CHAT = '628111@s.whatsapp.net'
const GROUP = '120363001@g.us'

test('dueEntries: happy path returns due entries across chats, oldest-due first, and removes nothing', () => {
	const registry = new ScheduledMessageRegistry()
	const key = generateRevealKey()
	registry.add({ chatId: CHAT, content: { text: 'later' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW, id: 'b-id' }, key)
	registry.add({ chatId: GROUP, content: { text: 'sooner' }, sendAtSeconds: NOW + 600, nowSeconds: NOW, id: 'a-id' }, key)
	registry.add({ chatId: CHAT, content: { text: 'future' }, sendAtSeconds: NOW + 7200, nowSeconds: NOW, id: 'c-id' }, key)

	assert.deepEqual(registry.dueEntries(NOW), [])
	assert.deepEqual(
		registry.dueEntries(NOW + 3600).map((entry) => entry.id),
		['a-id', 'b-id']
	)
	assert.deepEqual(
		registry.dueEntries(NOW + 7200).map((entry) => entry.id),
		['a-id', 'b-id', 'c-id']
	)
	// Enumeration is a read: nothing was consumed.
	assert.equal(registry.count(CHAT), 2)
	assert.equal(registry.count(GROUP), 1)
	registry.dispose()
})

test('dueEntries: a malformed clock reading is a structured refusal', () => {
	const registry = new ScheduledMessageRegistry()
	assert.throws(() => registry.dueEntries(-1), hasCode('scheduled/invalid-input'))
	assert.throws(() => registry.dueEntries(1.5), hasCode('scheduled/invalid-input'))
	assert.throws(() => registry.dueEntries('soon'), hasCode('scheduled/invalid-input'))
	assert.throws(() => registry.dueEntries(Number.NaN), hasCode('scheduled/invalid-input'))
	registry.dispose()
})

// ---- resendTargetForDeleted ------------------------------------------------------

const storedMessage = (over = {}) => ({
	id: 'M1',
	chatId: GID,
	from: JID,
	fromMe: false,
	content: { text: 'jangan hapus' },
	timestamp: 1_700_000_000,
	...over
})

test('resendTargetForDeleted: happy path yields the deletion chat and the retained content', () => {
	const target = resendTargetForDeleted({ chat: GID, deletedBy: JID, message: storedMessage() })
	assert.equal(target.chat, GID)
	assert.deepEqual(target.content, { text: 'jangan hapus' })
})

test('resendTargetForDeleted: no retained copy is a structured unavailable refusal, never an undefined send', () => {
	assert.throws(() => resendTargetForDeleted({ chat: GID, deletedBy: JID }), hasCode('runtime/anti-delete-message-unavailable'))
	assert.throws(
		() => resendTargetForDeleted({ chat: GID, deletedBy: JID, message: storedMessage({ content: {} }) }),
		hasCode('runtime/anti-delete-message-unavailable')
	)
})

test('resendTargetForDeleted: malformed info and a chat mismatch are structured invalid-info refusals', () => {
	assert.throws(() => resendTargetForDeleted(null), hasCode('runtime/anti-delete-invalid-info'))
	assert.throws(() => resendTargetForDeleted({ deletedBy: JID, message: storedMessage() }), hasCode('runtime/anti-delete-invalid-info'))
	assert.throws(
		() => resendTargetForDeleted({ chat: GID, deletedBy: JID, message: storedMessage({ chatId: '999@g.us' }) }),
		hasCode('runtime/anti-delete-invalid-info')
	)
})
