// fix332-fix1649-identitymap-leading-zero-fold —
// HB-795 addendum 118 (batch 3.0.32 item 81):
// IdentityMap.canonicalKey folded the server but not
// leading zeros — links are stored under the
// zero-free key, so a lookup spelled '00123@…'
// missed the stored pair in both directions, the
// same-class alternate stayed unknown, and the
// send-lock form sets of the two spellings stopped
// intersecting (two concurrent sends to one peer
// took disjoint locks). canonicalKey now drops
// leading zeros from a digit user part, mirroring
// userIdentityKeyOf; stored keys do not change.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap, userIdentityKeyOf } from '../dist/esm/identity/index.js'

test('control: plain spellings answer both directions and same-class', () => {
	const map = new IdentityMap()
	map.link('123@s.whatsapp.net', '456@lid')
	assert.equal(map.lidFor('123@s.whatsapp.net'), '456@lid')
	assert.equal(map.pnFor('456@lid'), '123@s.whatsapp.net')
	assert.equal(map.lidFor('456@hosted.lid'), '456@lid')
	assert.equal(map.pnFor('123@hosted'), '123@s.whatsapp.net')
})

test('leading-zero spellings find the stored pair in both directions', () => {
	const map = new IdentityMap()
	map.link('123@s.whatsapp.net', '456@lid')
	assert.equal(map.lidFor('00123@s.whatsapp.net'), '456@lid')
	assert.equal(map.pnFor('0456@lid'), '123@s.whatsapp.net')
})

test('leading-zero spellings answer their same-class form without a link', () => {
	const map = new IdentityMap()
	assert.equal(map.lidFor('0456@hosted.lid'), '456@lid')
	assert.equal(map.pnFor('00123@hosted'), '123@s.whatsapp.net')
})

test('the lock form sets of both spellings intersect', () => {
	const map = new IdentityMap()
	map.link('123@s.whatsapp.net', '456@lid')
	const formsOf = (jid) => new Set([jid, map.lidFor(jid), map.pnFor(jid)].filter((form) => form !== undefined))
	const plain = formsOf('123@s.whatsapp.net')
	const zeroed = formsOf('00123@s.whatsapp.net')
	assert.ok([...zeroed].some((form) => plain.has(form)), 'the zero-spelled peer must share a lock form with its plain twin')
})

test('control: the identity key contrast the fix mirrors', () => {
	assert.equal(userIdentityKeyOf('00123@s.whatsapp.net'), '123@s.whatsapp.net')
})

test('control: a malformed user part still answers unknown', () => {
	const map = new IdentityMap()
	assert.equal(map.lidFor('000@hosted.lid'), undefined)
	assert.equal(map.pnFor('0@hosted'), undefined)
})
