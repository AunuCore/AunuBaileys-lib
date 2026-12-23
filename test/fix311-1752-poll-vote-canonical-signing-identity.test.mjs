// fix311-1752 — HB-950 addendum 5: vote sign/AAD identities
// were not canonicalised, so a vote encrypted under a device or
// leading-zero spelling failed against the canonical stanza
// spelling (and vice versa for the creator). Both ends now sign
// the canonical identity storage keeps. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'

const SECRET = new Uint8Array(32).fill(7)
const CREATOR = '628111@s.whatsapp.net'
const VOTER = '628222@s.whatsapp.net'

const makePolls = () => {
	const polls = new PollManager({})
	polls.registerPoll({
		id: 'POLL-1752',
		chatId: '120363000000000000@g.us',
		name: 'Pilih',
		options: ['a', 'b'],
		secret: SECRET,
		creatorJid: CREATOR
	})
	return polls
}

test('fix1752: device/leading-zero voter spellings decrypt under the canonical spelling', () => {
	const polls = makePolls()
	const hash = sha256HexOf('a')
	for (const spelling of ['628222:5@s.whatsapp.net', '00628222@s.whatsapp.net', VOTER]) {
		const enc = polls.encryptVote([hash], 'POLL-1752', spelling, CREATOR, SECRET)
		assert.deepEqual(polls.decryptVote(enc, 'POLL-1752', VOTER), [hash], `voter spelling ${spelling} round-trips`)
	}
})

test('fix1752: a device-spelling creator encrypts for the canonical stored creator', () => {
	const polls = makePolls()
	const hash = sha256HexOf('b')
	const enc = polls.encryptVote([hash], 'POLL-1752', VOTER, '628111:3@s.whatsapp.net', SECRET)
	assert.deepEqual(polls.decryptVote(enc, 'POLL-1752', VOTER), [hash])
	const enc2 = polls.encryptVote([hash], 'POLL-1752', VOTER, CREATOR, SECRET)
	assert.deepEqual(polls.decryptVote(enc2, 'POLL-1752', '00628222@s.whatsapp.net', '628111:3@s.whatsapp.net'), [hash])
})
