// fix329-snapshot-directpath-query.test.mjs — HB-1035 addendum 50.
//
// Field evidence (diag.15b, 18 Dec 2026): with the LT fold fixed,
// four collections synced against the real server, but
// regular_high failed twice with "the external snapshot
// reference carries an unusable directPath" and the snapshot
// downloader was never called. A server-issued directPath
// carries its auth query (?ccb=11-4&oh=...&oe=...); the plain
// media predicate rejects '?' outright (HB-1021), so every
// genuine external snapshot reference was refused before any
// download. The with-query predicate judges the pathname by
// the plain rule and the query by a strict parameter shape.

import assert from 'node:assert/strict'
import test from 'node:test'

import { isValidMediaDirectPath, isValidMediaDirectPathWithQuery } from '../dist/esm/services/media.js'

const GENUINE = '/v/t62.7118-24/12345678_987654321_n.enc?ccb=11-4&oh=01_Q5AaIExampleOhValue_ABC-123&oe=65F0A1B2'

test('a genuine server-issued directPath with its auth query is accepted', () => {
	assert.equal(isValidMediaDirectPathWithQuery(GENUINE), true)
	assert.equal(isValidMediaDirectPath(GENUINE), false)
})

test('a bare directPath keeps the plain verdict', () => {
	assert.equal(isValidMediaDirectPathWithQuery('/v/t62.7118-24/12345678_n.enc'), true)
	assert.equal(isValidMediaDirectPathWithQuery('/v/../secret'), false)
})

test('smuggling shapes stay refused', () => {
	assert.equal(isValidMediaDirectPathWithQuery('/v/%2e%2e/secret?ccb=11-4'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?ccb=11-4#evil'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?oh=a%2Fb'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?oh=a%zz'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?ccb'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?oh=a b'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?oh=a?b=1'), false)
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?oh=a\\b'), false)
	assert.equal(isValidMediaDirectPathWithQuery('https://evil.example/v/x.enc?ccb=11-4'), false)
})

test('percent-escaped auth values pass', () => {
	assert.equal(isValidMediaDirectPathWithQuery('/v/x.enc?ccb=11-4&oh=abc%3D%3D&oe=65F0'), true)
})
