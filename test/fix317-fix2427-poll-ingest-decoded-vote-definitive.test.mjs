// fix2427 (HB-950 addendum 9): a lawful ingestDecodedVote
// input record or selectedHashes list carrying the
// definitive failure fields was still aggregated as a
// vote, although the material stated failure. Each
// carrier now takes the invalid-vote verdict malformed
// material already takes there. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'

const FIELD_VARIANTS = [
	['an error field', { error: 'read failed' }],
	['acknowledged false', { acknowledged: false }],
	['a non-empty errors field', { errors: ['read failed'] }]
]
const LEGACY_VARIANTS = [{ error: 0 }, { error: [] }, { error: '' }, { errors: [] }]
const withFields = (value, fields) => Object.assign(value, fields)
const expectCode = (code, run) => assert.throws(run, (error) => error?.code === code)

const CREATOR = '628111@s.whatsapp.net'
const VOTER = '628222@s.whatsapp.net'
const makeManager = () => {
	const manager = new PollManager({ onContent: undefined })
	manager.registerPoll({
		id: 'P1',
		chatId: '628333@s.whatsapp.net',
		name: 'Pilih',
		options: ['A', 'B'],
		secret: new Uint8Array(32).fill(0x42),
		creatorJid: CREATOR
	})
	return manager
}

const makeInput = () => ({ pollId: 'P1', voter: VOTER, selectedHashes: [sha256HexOf('B')] })

test('fix2427 control: a lawful decoded vote aggregates', () => {
	const manager = makeManager()
	manager.ingestDecodedVote(makeInput())
	const results = manager.getResults('P1')
	assert.equal(results.totalVoters, 1)
	assert.deepEqual(results.counts, { A: 0, B: 1 })
})

for (const [label, fields] of FIELD_VARIANTS) {
	test(`fix2427: an input record with ${label} is refused`, () => {
		const manager = makeManager()
		expectCode('messages/invalid-vote', () => manager.ingestDecodedVote(withFields(makeInput(), fields)))
		assert.equal(manager.getResults('P1').totalVoters, 0)
	})

	test(`fix2427: a selectedHashes list with ${label} is refused`, () => {
		const manager = makeManager()
		const input = makeInput()
		input.selectedHashes = withFields([sha256HexOf('B')], fields)
		expectCode('messages/invalid-vote', () => manager.ingestDecodedVote(input))
		assert.equal(manager.getResults('P1').totalVoters, 0)
	})
}

test('fix2427 contrast: an error-only input is refused', () => {
	const manager = makeManager()
	expectCode('messages/invalid-vote', () => manager.ingestDecodedVote({ error: 'vote read failed' }))
})

test('fix2427 legacy: empty failure spellings still aggregate', () => {
	for (const fields of LEGACY_VARIANTS) {
		const manager = makeManager()
		const input = withFields(makeInput(), fields)
		input.selectedHashes = withFields([sha256HexOf('B')], fields)
		manager.ingestDecodedVote(input)
		assert.deepEqual(manager.getResults('P1').counts, { A: 0, B: 1 })
	}
})

test('fix2427 no-data: an unreadable error field does not judge the input', () => {
	const manager = makeManager()
	const input = makeInput()
	Object.defineProperty(input, 'error', {
		get() {
			throw new Error('unreadable')
		}
	})
	manager.ingestDecodedVote(input)
	assert.equal(manager.getResults('P1').totalVoters, 1)
})
