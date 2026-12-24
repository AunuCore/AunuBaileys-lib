// fix2363 (HB-950 addendum 8): a lawful poll record,
// poll secret, encrypted-vote record, vote payload or vote
// IV carrying the definitive failure fields was still
// registered or decrypted, although the material stated
// failure. Each carrier now takes the verdict its site
// already gives malformed material (messages/invalid-poll
// at registration, messages/invalid-vote at decryption,
// the verdict an error-only enc already took). Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'

const withFields = (value, fields) => Object.assign(value, fields)
const SECRET = new Uint8Array(32).fill(0x42)
const CREATOR = '628111@s.whatsapp.net'
const VOTER = '628222@s.whatsapp.net'
const makePoll = () => ({
	id: 'P1',
	chatId: '628333@s.whatsapp.net',
	name: 'Pilih',
	options: ['A', 'B'],
	secret: new Uint8Array(SECRET),
	creatorJid: CREATOR
})
const makeManager = () => new PollManager({ onContent: undefined })
const registeredManager = () => {
	const manager = makeManager()
	manager.registerPoll(makePoll())
	return manager
}
const makeEnc = (manager) => manager.encryptVote([sha256HexOf('A')], 'P1', VOTER, CREATOR, new Uint8Array(SECRET))
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

test('fix2363 control: a lawful poll registers and its vote decrypts', () => {
	const manager = registeredManager()
	const hashes = manager.decryptVote(makeEnc(manager), 'P1', VOTER)
	assert.equal(hashes.length, 1)
	assert.equal(hashes[0], sha256HexOf('A'))
})

for (const [label, fields] of [
	['an error field', { error: 'poll read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['poll read failed'] }]
]) {
	test(`fix2363: a poll record with ${label} is refused`, () => {
		const manager = makeManager()
		expectCode('messages/invalid-poll', () => manager.registerPoll(withFields(makePoll(), fields)))
		assert.equal(manager.getPoll('P1'), undefined)
	})

	test(`fix2363: a poll secret with ${label} is refused`, () => {
		const manager = makeManager()
		const poll = makePoll()
		poll.secret = withFields(new Uint8Array(SECRET), fields)
		expectCode('messages/invalid-poll', () => manager.registerPoll(poll))
		assert.equal(manager.getPoll('P1'), undefined)
	})

	test(`fix2363: an enc record with ${label} is refused`, () => {
		const manager = registeredManager()
		expectCode('messages/invalid-vote', () => manager.decryptVote(withFields(makeEnc(manager), fields), 'P1', VOTER))
	})

	test(`fix2363: a vote payload with ${label} is refused`, () => {
		const manager = registeredManager()
		const enc = makeEnc(manager)
		enc.encPayload = withFields(enc.encPayload, fields)
		expectCode('messages/invalid-vote', () => manager.decryptVote(enc, 'P1', VOTER))
	})

	test(`fix2363: a vote IV with ${label} is refused`, () => {
		const manager = registeredManager()
		const enc = makeEnc(manager)
		enc.encIv = withFields(enc.encIv, fields)
		expectCode('messages/invalid-vote', () => manager.decryptVote(enc, 'P1', VOTER))
	})
}

test('fix2363 contrast: an error-only enc is refused', () => {
	const manager = registeredManager()
	expectCode('messages/invalid-vote', () => manager.decryptVote({ error: 'vote read failed' }, 'P1', VOTER))
})

test('fix2363 legacy: empty failure spellings still register and decrypt', () => {
	for (const fields of [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]) {
		const manager = makeManager()
		const poll = makePoll()
		poll.secret = withFields(new Uint8Array(SECRET), fields)
		manager.registerPoll(poll)
		const enc = withFields(makeEnc(manager), fields)
		assert.equal(manager.decryptVote(enc, 'P1', VOTER).length, 1)
	}
})
