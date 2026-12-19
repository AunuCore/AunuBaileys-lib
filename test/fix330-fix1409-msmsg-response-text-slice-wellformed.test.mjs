// fix1409 (HB-1018 addendum 120): the msmsg unified
// response caps — each text part and the joined text, both
// at 100,000 — were raw slices, so a response whose
// 100,000th code unit split a surrogate pair surfaced a
// lone surrogate (rendered U+FFFD downstream). Both caps
// now use the kernel well-formed renderer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseUnifiedResponseData, textFromUnifiedResponse } from '../dist/esm/services/meta-ai.js'

const ASTRAL = '\u{1F600}'

test('fix1409: a part astral character straddling the 100,000 cap drops whole', () => {
	const response = parseUnifiedResponseData([`${'a'.repeat(99_999)}${ASTRAL}${'b'.repeat(10)}`])
	assert.equal(response.parts.length, 1)
	assert.equal(response.parts[0].text, 'a'.repeat(99_999), 'the dangling high surrogate is dropped, not replaced')
})

test('fix1409: the joined-text cap drops a straddling astral character whole', () => {
	const response = parseUnifiedResponseData(['a'.repeat(59_999), `${'b'.repeat(39_999)}${ASTRAL}${'c'.repeat(10)}`])
	const text = textFromUnifiedResponse(response)
	assert.equal(text.length, 99_999)
	assert.ok(text.endsWith('b'), 'the joined cap drops the pair whole at the boundary')
	assert.ok(!text.includes(ASTRAL))
	assert.ok(!text.includes('�'))
})

test('fix1409 control: a pair fully inside the cap survives, short text unchanged', () => {
	const response = parseUnifiedResponseData([`${'a'.repeat(99_998)}${ASTRAL}${'b'.repeat(10)}`])
	assert.equal(response.parts[0].text, `${'a'.repeat(99_998)}${ASTRAL}`)

	const short = parseUnifiedResponseData(['halo dunia'])
	assert.equal(short.parts[0].text, 'halo dunia')
	assert.equal(textFromUnifiedResponse(short), 'halo dunia')
})
