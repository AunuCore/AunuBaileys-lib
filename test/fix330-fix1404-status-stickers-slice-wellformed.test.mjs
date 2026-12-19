// fix1404 (HB-1018 addendum 118): the music-options key echo
// sliced raw at 512 code units — a slice landing between the
// halves of a surrogate pair manufactured a lone surrogate
// that the error boundary then rendered as U+FFFD. The echo
// now truncates well-formed. Trials fail without the fix;
// controls pin the intact-pair and plain echoes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMusicMessage } from '../dist/esm/services/status-stickers.js'

const attempt = (fn) => {
	try {
		fn()
		return { ok: true }
	} catch (err) {
		return { ok: false, err }
	}
}

const track = { title: 'Song', url: 'https://music.example.test/track' }

test('fix1404: a surrogate pair straddling the 512 boundary leaves no U+FFFD', () => {
	const boundaryKey = `${'a'.repeat(511)}😀${'b'.repeat(100)}`
	const result = attempt(() => buildMusicMessage(track, { [boundaryKey]: 1 }))
	assert.equal(result.ok, false, 'the unknown music option must refuse')
	assert.equal(result.err.code, 'content/sticker-invalid-input')
	assert.ok(!result.err.message.includes('\uFFFD'), 'the capped echo must not manufacture U+FFFD')
	assert.ok(result.err.message.includes('a'.repeat(511)), 'the echo keeps the text before the pair')
	assert.ok(!result.err.message.includes('😀'), 'the straddling pair is dropped whole, not halved')
})

test('fix1404 control: a pair fully inside the cap echoes intact', () => {
	const insideKey = `${'a'.repeat(510)}😀${'b'.repeat(100)}`
	const result = attempt(() => buildMusicMessage(track, { [insideKey]: 1 }))
	assert.equal(result.ok, false)
	assert.ok(result.err.message.includes('😀'), 'an intact pair inside the cap survives')
	assert.ok(!result.err.message.includes('\uFFFD'))
})

test('fix1404 control: a plain long key caps at 512', () => {
	const result = attempt(() => buildMusicMessage(track, { ['x'.repeat(1000)]: 1 }))
	assert.equal(result.ok, false)
	assert.ok(result.err.message.includes('x'.repeat(512)))
	assert.ok(!result.err.message.includes('x'.repeat(513)))
})
