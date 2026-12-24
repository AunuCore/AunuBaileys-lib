// fix2286 (HB-878 addendum 44): a lawful customUploadHosts
// array carrying a definitive refusal field was installed,
// so uploads landed on its first custom host. The array now
// refuses service/invalid-request at construction, the
// error-only verdict; empty refusal fields stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err && err.code === code
const port = { query: async () => ({ tag: 'iq', attrs: {}, content: [] }), onNode: () => () => {}, sendNode: () => {} }
const build = (customUploadHosts) => new MediaService(port, undefined, { customUploadHosts })

test('fix2286 control: clean and empty-refusal host arrays construct', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const media = build(Object.assign(['cdn.example.com'], refusal))
		assert.equal(media.name, 'media')
		media.dispose()
	}
})

test('fix2286: a definitive host array refuses construction', () => {
	for (const refusal of [{ error: 'hosts failed' }, { acknowledged: false }, { errors: [{ message: 'hosts failed' }] }]) {
		assert.throws(() => build(Object.assign(['cdn.example.com'], refusal)), hasCode('service/invalid-request'))
	}
})

test('fix2286 contrast: an error-only host list keeps the invalid-request verdict', () => {
	assert.throws(() => build({ error: 'hosts failed' }), hasCode('service/invalid-request'))
})
