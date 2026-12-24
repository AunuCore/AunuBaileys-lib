// fix2093 (HB-982 addendum 247): decryptVote copied and
// decrypted an unbounded payload and returned an unbounded
// distinct-hash list. The payload is length-capped before
// the copy and the distinct count is capped during the
// walk at the ingest selection cap. Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv, createHash, createHmac } from 'node:crypto'
import test from 'node:test'

import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'

const SECRET = new Uint8Array(32).fill(7)
const CREATOR = '628111@s.whatsapp.net'
const VOTER = '628222@s.whatsapp.net'
const POLL_ID = 'POLL-2093'

const makePolls = () => {
	const polls = new PollManager({})
	polls.registerPoll({
		id: POLL_ID,
		chatId: '120363000000000000@g.us',
		name: 'Pilih',
		options: ['a', 'b'],
		secret: SECRET,
		creatorJid: CREATOR
	})
	return polls
}

const craftVote = (hashHexes) => {
	const sign = Buffer.concat([
		Buffer.from(POLL_ID, 'utf8'),
		Buffer.from(CREATOR, 'utf8'),
		Buffer.from(VOTER, 'utf8'),
		Buffer.from('Poll Vote', 'utf8'),
		Buffer.from([1])
	])
	const key0 = createHmac('sha256', Buffer.alloc(32)).update(SECRET).digest()
	const decKey = createHmac('sha256', key0).update(sign).digest()
	const plaintext = Buffer.concat(hashHexes.map((hex) => {
		const hash = Buffer.from(hex, 'hex')
		return Buffer.concat([Buffer.from([0x0a, hash.length]), hash])
	}))
	const encIv = Buffer.alloc(12, 3)
	const cipher = createCipheriv('aes-256-gcm', decKey, encIv)
	cipher.setAAD(Buffer.from(`${POLL_ID}\u0000${VOTER}`, 'utf8'))
	const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
	return { encPayload: new Uint8Array(Buffer.concat([body, cipher.getAuthTag()])), encIv: new Uint8Array(encIv) }
}

const distinctHashes = (count) => Array.from({ length: count }, (_, i) => createHash('sha256').update(`hash-${i}`).digest('hex'))

test('fix2093 control: a small vote decrypts, and 256 distinct hashes still pass', () => {
	const polls = makePolls()
	assert.deepEqual(polls.decryptVote(craftVote([sha256HexOf('a')]), POLL_ID, VOTER), [sha256HexOf('a')])
	assert.equal(polls.decryptVote(craftVote(distinctHashes(256)), POLL_ID, VOTER).length, 256)
})

test('fix2093: an oversized payload refuses invalid-vote before decryption', () => {
	const polls = makePolls()
	assert.throws(
		() => polls.decryptVote({ encPayload: new Uint8Array(4 * 1024 * 1024), encIv: new Uint8Array(12) }, POLL_ID, VOTER),
		(err) => err.code === 'messages/invalid-vote'
	)
})

test('fix2093: more than 256 distinct hashes refuses invalid-vote', () => {
	const polls = makePolls()
	assert.throws(
		() => polls.decryptVote(craftVote(distinctHashes(1000)), POLL_ID, VOTER),
		(err) => err.code === 'messages/invalid-vote'
	)
})
