// fix2057 (HB-982 addendum 235): the exported allowed-host
// predicate verdicted a megabyte hostname fetchable, outside
// the DNS length cap parseMediaHost enforces. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { isAllowedMediaHost } from '../dist/esm/services/media.js'

test('fix2057: an overlong hostname is not allowed', () => {
	assert.equal(isAllowedMediaHost(`${'a'.repeat(1_000_000)}.whatsapp.net`), false)
	assert.equal(isAllowedMediaHost(`${'a'.repeat(241)}.whatsapp.net`), false)
})

test('fix2057 control: allowed hosts at and under the cap still pass', () => {
	assert.equal(isAllowedMediaHost('mmg.whatsapp.net'), true)
	assert.equal(isAllowedMediaHost('whatsapp.net'), true)
	// fix2080 (HB-878 addendum 38): labels cap at 63 chars, so the
	// at-cap control is a 253-char host of legal labels, not one
	// 240-char label.
	assert.equal(
		isAllowedMediaHost(`${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(51)}.fbcdn.net`),
		true
	)
	assert.equal(isAllowedMediaHost('evil.example'), false)
	assert.equal(isAllowedMediaHost(undefined), false)
})
