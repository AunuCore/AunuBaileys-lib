// fix1506 (HB-1004 addendum 354): authorizeGroupHistoryRetry promises
// to be pure and total, but it iterated the host alternatesOf answer
// unguarded — a non-iterable answer (42, null, an object) threw a raw
// TypeError out of the predicate, and a string answer iterated its
// characters, silently authorizing a requester that merely contains
// the recipient as a substring.
import assert from 'node:assert/strict'
import test from 'node:test'
import { authorizeGroupHistoryRetry } from '../dist/esm/services/group-history.js'

const base = { bundleRecipient: '628111@s.whatsapp.net', requester: '999@lid' }

test('non-array alternates answers deny without throwing', () => {
	assert.equal(authorizeGroupHistoryRetry({ ...base, alternatesOf: () => 42 }), false)
	assert.equal(authorizeGroupHistoryRetry({ ...base, alternatesOf: () => null }), false)
	assert.equal(authorizeGroupHistoryRetry({ ...base, alternatesOf: () => ({}) }), false)
})

test('a string alternates answer never substring-authorizes', () => {
	assert.equal(authorizeGroupHistoryRetry({ ...base, alternatesOf: () => '999@lid' }), false)
})

test('a valid alternates array still authorizes', () => {
	assert.equal(authorizeGroupHistoryRetry({ ...base, alternatesOf: () => ['999@lid'] }), true)
})

test('a direct recipient match survives a broken hook', () => {
	assert.equal(authorizeGroupHistoryRetry({ bundleRecipient: '628111@s.whatsapp.net', requester: '628111@s.whatsapp.net', alternatesOf: () => 42 }), true)
})

test('control: a foreign requester without alternates denies', () => {
	assert.equal(authorizeGroupHistoryRetry({ bundleRecipient: '628111@s.whatsapp.net', requester: '628222@s.whatsapp.net' }), false)
})
