// fix2066 (HB-950 addendum 6): poll address predicates took
// any digit user part, storing ghost chat/creator/voter
// identities (user 0, 40 digits, :999 device, device-suffixed
// group) while refusing a lawful dash group. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PollManager } from '../dist/esm/services/poll.js'

const makeManager = () => new PollManager({ send: async () => ({ id: 'P1' }) })

for (const ghost of [
	'0@s.whatsapp.net',
	`${'1'.repeat(40)}@s.whatsapp.net`,
	'628222:999@s.whatsapp.net',
	'120363000000000000:5@g.us',
	'120363000-123-456@g.us'
]) {
	test(`fix2066: ghost chat ${ghost.slice(0, 32)} is refused at registerPoll`, () => {
		assert.throws(
			() => makeManager().registerPoll({ id: 'P1', chatId: ghost, name: 'Poll', options: ['A', 'B'] }),
			(err) => err.code === 'messages/invalid-poll'
		)
	})
}

test('fix2066: ghost creator and ghost voter are refused', () => {
	assert.throws(
		() =>
			makeManager().registerPoll({
				id: 'P1',
				chatId: '628222@s.whatsapp.net',
				name: 'Poll',
				options: ['A', 'B'],
				creatorJid: '0@s.whatsapp.net'
			}),
		(err) => err.code === 'messages/invalid-poll'
	)
	const manager = makeManager()
	manager.registerPoll({ id: 'P1', chatId: '628222@s.whatsapp.net', name: 'Poll', options: ['A', 'B'] })
	assert.throws(
		() => manager.ingestDecodedVote({ pollId: 'P1', voter: '628333:999@s.whatsapp.net', selectedHashes: [] }),
		(err) => err.code === 'messages/invalid-vote'
	)
})

test('fix2066 control: dash group, peer and keyable-device addresses register', () => {
	const manager = makeManager()
	const group = manager.registerPoll({
		id: 'P1',
		chatId: '120363000-123456@g.us',
		name: 'Poll',
		options: ['A', 'B'],
		creatorJid: '628222:5@s.whatsapp.net'
	})
	assert.equal(group.chatId, '120363000-123456@g.us')
	assert.equal(group.creatorJid, '628222@s.whatsapp.net')
	manager.ingestDecodedVote({ pollId: 'P1', voter: '628333@s.whatsapp.net', selectedHashes: [] })
})
