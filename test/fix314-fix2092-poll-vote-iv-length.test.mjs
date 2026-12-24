// fix2092 (HB-950 addendum 7): decryptVote accepted any
// non-empty IV, so a vote crafted under a 1- or 100-byte IV
// decrypted like a lawful 12-byte-IV vote. The IV is now
// exactly 12 bytes at the gate. Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv, createHmac } from 'node:crypto'
import test from 'node:test'

import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'

const SECRET = new Uint8Array(32).fill(7)
const CREATOR = '628111@s.whatsapp.net'
const VOTER = '628222@s.whatsapp.net'
const POLL_ID = 'POLL-2092'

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

// Craft a vote under an arbitrary IV length, following the
// derivation recorded at the top of poll.ts.
const craftVote = (hashHex, ivLength) => {
	const sign = Buffer.concat([
		Buffer.from(POLL_ID, 'utf8'),
		Buffer.from(CREATOR, 'utf8'),
		Buffer.from(VOTER, 'utf8'),
		Buffer.from('Poll Vote', 'utf8'),
		Buffer.from([1])
	])
	const key0 = createHmac('sha256', Buffer.alloc(32)).update(SECRET).digest()
	const decKey = createHmac('sha256', key0).update(sign).digest()
	const hash = Buffer.from(hashHex, 'hex')
	const plaintext = Buffer.concat([Buffer.from([0x0a, hash.length]), hash])
	const encIv = Buffer.alloc(ivLength, 3)
	const cipher = createCipheriv('aes-256-gcm', decKey, encIv)
	cipher.setAAD(Buffer.from(`${POLL_ID}\u0000${VOTER}`, 'utf8'))
	const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
	return { encPayload: new Uint8Array(Buffer.concat([body, cipher.getAuthTag()])), encIv: new Uint8Array(encIv) }
}

test('fix2092 control: a 12-byte IV vote decrypts', () => {
	const polls = makePolls()
	const hash = sha256HexOf('a')
	assert.deepEqual(polls.decryptVote(craftVote(hash, 12), POLL_ID, VOTER), [hash])
})

for (const ivLength of [1, 11, 13, 100]) {
	test(`fix2092: a ${ivLength}-byte IV vote refuses invalid-vote`, () => {
		const polls = makePolls()
		assert.throws(
			() => polls.decryptVote(craftVote(sha256HexOf('a'), ivLength), POLL_ID, VOTER),
			(err) => err.code === 'messages/invalid-vote'
		)
	})
}
