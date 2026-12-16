// fix325-g2-usync.test.mjs — batch 3.0.25 G2 item 36
// (HB-982 addendum 128): parseFeatureUser walked the raw
// content array with no budget and no binding to the recorded
// feature set, and a revoked content proxy threw raw.

import assert from 'node:assert/strict'
import test from 'node:test'

import { USYNC_FEATURES, parseFeatureUser } from '../dist/esm/services/usync-protocols.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const featureUser = (children) => node('user', {}, [node('feature', {}, children)])

test('item 36: only recorded feature tags surface, first copy wins, values capped', () => {
	const recorded = USYNC_FEATURES[0]
	const info = parseFeatureUser(
		featureUser([
			node(recorded, { value: 'first' }),
			node(recorded, { value: 'second' }),
			node('not_a_recorded_feature', { value: 'ghost' }),
			node(USYNC_FEATURES[1], { value: 'x'.repeat(300) })
		])
	)
	assert.equal(info.features[recorded], 'first')
	assert.equal(info.features['not_a_recorded_feature'], undefined)
	assert.equal(info.features[USYNC_FEATURES[1]], undefined, 'an overlong value does not surface')
})

test('item 36: a revoked content proxy takes the structured verdict, not a raw throw', () => {
	const { proxy, revoke } = Proxy.revocable([], {})
	revoke()
	const user = node('user', {}, [{ tag: 'feature', attrs: {}, content: proxy }])
	const info = parseFeatureUser(user)
	assert.deepEqual(info.features, {})
})

test('item 36: error code/text take the length cap', () => {
	const info = parseFeatureUser(featureUser([node('error', { code: 'x'.repeat(300) }, 'y'.repeat(300))]))
	assert.equal(info.errorCode, undefined)
	assert.equal(info.errorText, undefined)
	const ok = parseFeatureUser(featureUser([node('error', { code: '401' }, 'gone')]))
	assert.equal(ok.errorCode, '401')
	assert.equal(ok.errorText, 'gone')
})
