// fix1444 (HB-982 addendum 183, absorbing the run-3047
// lone-surrogate note): buildStoredZip judged only the uint16
// name-length domain — empty, duplicate, traversal, separator
// and control-bearing entry names rode into the archive,
// where a naive extractor writes them outside its target
// directory or picks one of two same-named entries. Entry
// names now take the plain-file-name domain (the reqPackId
// discipline, lone surrogates included). Trials fail without
// the fix; controls pin the honest archive.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStoredZip } from '../dist/esm/services/sticker-pack.js'

const entry = (name) => ({ name, bytes: new Uint8Array([1, 2, 3]) })

const attempt = (entries) => {
	try {
		return { ok: true, value: buildStoredZip(entries) }
	} catch (err) {
		return { ok: false, err }
	}
}

const assertInvalidZip = (entries, why) => {
	const result = attempt(entries)
	assert.equal(result.ok, false, why)
	assert.equal(result.err.code, 'sticker-pack/invalid-zip', why)
}

test('fix1444: duplicate entry names refuse', () => {
	assertInvalidZip([entry('x.webp'), entry('x.webp')], 'two entries under one name are ambiguous on extraction')
})

test('fix1444: an empty entry name refuses', () => {
	assertInvalidZip([entry('')], 'an unnamed entry names nothing')
	assertInvalidZip([entry('   ')], 'a blank name is no name')
})

test('fix1444: traversal and separator names refuse', () => {
	assertInvalidZip([entry('../up.webp')], 'a parent segment escapes the extraction directory')
	assertInvalidZip([entry('a/b.webp')], 'a slash names a path, not a plain file name')
	assertInvalidZip([entry('dir\\evil.webp')], 'a backslash names a path, not a plain file name')
	assertInvalidZip([entry('.')], 'a dot segment is not a file name')
	assertInvalidZip([entry('..')], 'a dot-dot segment is not a file name')
})

test('fix1444: control-bearing and lone-surrogate names refuse', () => {
	assertInvalidZip([entry('a\u0000b.webp')], 'a NUL control rides into no file name')
	assertInvalidZip([entry('a\u202eb.webp')], 'a bidi control rides into no file name')
	assertInvalidZip([entry('a\ud800b.webp')], 'a lone surrogate is not well-formed text a file name can carry')
	assertInvalidZip([entry('a\udc00b.webp')], 'a lone low surrogate is not well-formed text')
})

test('fix1444: an over-long plain name refuses', () => {
	assertInvalidZip([entry(`${'a'.repeat(256)}.webp`)], 'the plain-file-name domain caps at 255 characters')
})

test('fix1444 control: plain distinct names build the archive', () => {
	const result = attempt([entry('x.webp'), entry('tray.webp')])
	assert.equal(result.ok, true)
	assert.ok(result.value.byteLength > 0)
})

test('fix1444 control: a non-ASCII plain name builds', () => {
	const result = attempt([entry('päkét-1.webp')])
	assert.equal(result.ok, true, 'the pack-id domain admits ordinary non-ASCII letters')
})
