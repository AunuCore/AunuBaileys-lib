// fix323-misc-identity-canonical.test.mjs — batch 3.0.23 G2b item 52:
// HB-1039 addendum 2 (IdentityMap keys canonical across hosted/plain).
// Fully offline against the identity map directly.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'

test('HB-1039 addendum 2: a hosted pair answers plain lookups in its hosted form', () => {
	const map = new IdentityMap()
	map.link('628111@hosted', '123456789@hosted.lid')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '123456789@hosted.lid')
	assert.equal(map.lidFor('628111@hosted'), '123456789@hosted.lid')
	assert.equal(map.pnFor('123456789@lid'), '628111@hosted')
	assert.equal(map.pnFor('123456789@hosted.lid'), '628111@hosted')
})

test('HB-1039 addendum 2: an unverified plain claim beside a hosted pair is the same pair, not a conflict', () => {
	const map = new IdentityMap()
	map.link('628111@hosted', '123456789@hosted.lid')
	assert.equal(map.linkAltClaim('628111@s.whatsapp.net', '123456789@lid'), true)
	// The established hosted forms stand.
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '123456789@hosted.lid')
})

test('HB-1039 addendum 2: a verified plain re-link updates the stored forms', () => {
	const map = new IdentityMap()
	map.link('628111@hosted', '123456789@hosted.lid')
	map.link('628111@s.whatsapp.net', '123456789@lid')
	assert.equal(map.lidFor('628111@hosted'), '123456789@lid')
	assert.equal(map.pnFor('123456789@hosted.lid'), '628111@s.whatsapp.net')
})

test('HB-1039 addendum 2: a device suffix never splits the pair', () => {
	const map = new IdentityMap()
	map.link('628111:4@s.whatsapp.net', '123456789:2@lid')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '123456789@lid')
	assert.equal(map.pnFor('123456789@lid'), '628111@s.whatsapp.net')
})
