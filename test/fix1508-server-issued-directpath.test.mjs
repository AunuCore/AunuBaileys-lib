// fix1508-server-issued-directpath.test.mjs — HB-1035 addendum 52.
//
// Field evidence (diag.16, 19 Dec 2026): with the addendum-50
// with-query predicate in place, regular_high still failed twice
// with "the external snapshot reference carries an unusable
// directPath" and the downloader was never called. The
// addendum-50 query-value alphabet excluded the base64
// alphabet's '=' padding and '/', and the predicate had no
// full-URL form. The server-issued variant keeps every
// anti-smuggling rejection and widens only the query-value
// alphabet to base64, plus a full-URL form judged on the
// media-host allowlist and normalized to pathname+search.

import assert from 'node:assert/strict'
import test from 'node:test'

import { isValidMediaDirectPathWithQuery, isValidServerIssuedDirectPath, normalizeServerIssuedDirectPath } from '../dist/esm/services/media.js'

test('a base64 auth value with padding and slash is accepted', () => {
	const locator = '/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=Ab3+/xY9==&oe=65F0A1B2'
	assert.equal(isValidMediaDirectPathWithQuery(locator), false)
	assert.equal(isValidServerIssuedDirectPath(locator), true)
	assert.equal(normalizeServerIssuedDirectPath(locator), locator)
})

test('a full-URL locator on an allowlisted media host normalizes to pathname+search', () => {
	const locator = 'https://mmg.whatsapp.net/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=Ab3+/xY9==&oe=65F0'
	assert.equal(normalizeServerIssuedDirectPath(locator), '/v/t62.7118-24/12345678_n.enc?ccb=11-4&oh=Ab3+/xY9==&oe=65F0')
})

test('a full-URL locator on a foreign host stays refused', () => {
	assert.equal(isValidServerIssuedDirectPath('https://evil.example/v/x.enc?ccb=11-4'), false)
	assert.equal(isValidServerIssuedDirectPath('https://mmg.whatsapp.net.evil.example/v/x.enc?ccb=11-4'), false)
})

test('smuggling shapes stay refused', () => {
	assert.equal(isValidServerIssuedDirectPath('/v/../secret?ccb=11-4'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/%2e%2e/secret?ccb=11-4'), false)
	assert.equal(isValidServerIssuedDirectPath('/v//x.enc?ccb=11-4'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?ccb=11-4#evil'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?oh=a%zz'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?oh=a%5cb'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?ccb'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?oh=a b'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?oh=a?b=1'), false)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?oh=a\\b'), false)
	assert.equal(isValidServerIssuedDirectPath('v/x.enc?ccb=11-4'), false)
	assert.equal(isValidServerIssuedDirectPath(''), false)
})

test('an encoded slash inside a query value is base64 alphabet, not smuggling', () => {
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?oh=a%2Fb'), true)
	assert.equal(isValidServerIssuedDirectPath('/v/x.enc?oh=a%2eb'), false)
})

test('the addendum-50 genuine shape still passes unchanged', () => {
	const genuine = '/v/t62.7118-24/12345678_987654321_n.enc?ccb=11-4&oh=01_Q5AaIExampleOhValue_ABC-123&oe=65F0A1B2'
	assert.equal(normalizeServerIssuedDirectPath(genuine), genuine)
	assert.equal(normalizeServerIssuedDirectPath('/v/t62.7118-24/12345678_n.enc'), '/v/t62.7118-24/12345678_n.enc')
})
