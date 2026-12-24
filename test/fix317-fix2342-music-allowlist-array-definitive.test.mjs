// fix2342 (HB-878 addendum 45): a lawful music allowlist
// array carrying a definitive refusal field still allowed
// its hosts. The array now refuses
// content/music-invalid-allowlist (and the predicate
// answers false), the error-only verdict; empty refusal
// fields stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMusicAllowlist, isMusicHostAllowed } from '../dist/esm/services/status-stickers.js'

const hasCode = (code) => (err) => err && err.code === code

test('fix2342 control: clean and empty-refusal allowlists allow their host', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const hosts = Object.assign(['example.test'], refusal)
		assert.deepEqual(buildMusicAllowlist(hosts), ['example.test'])
		assert.equal(isMusicHostAllowed('https://example.test/track', hosts), true)
	}
})

test('fix2342: a definitive allowlist array refuses and allows nothing', () => {
	for (const refusal of [{ error: 'allowlist failed' }, { acknowledged: false }, { errors: [{ message: 'allowlist failed' }] }]) {
		const hosts = Object.assign(['example.test'], refusal)
		assert.throws(() => buildMusicAllowlist(hosts), hasCode('content/music-invalid-allowlist'))
		assert.equal(isMusicHostAllowed('https://example.test/track', hosts), false)
	}
})

test('fix2342 contrast: an error-only allowlist keeps the invalid-allowlist verdict', () => {
	assert.throws(() => buildMusicAllowlist({ error: 'allowlist failed' }), hasCode('content/music-invalid-allowlist'))
	assert.equal(isMusicHostAllowed('https://example.test/track', { error: 'allowlist failed' }), false)
})
