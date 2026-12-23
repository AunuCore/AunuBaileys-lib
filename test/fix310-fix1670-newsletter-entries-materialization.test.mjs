// fix1670 (HB-982 addendum 201): the binary newsletter walk
// materialised Object.entries whole before slicing to 64 —
// every own-enumerable getter ran, including ones past the
// window, and a throwing getter at key 150 discarded the
// identity the first keys stated. The walk now reads keys
// without invoking getters and reads values per key, guarded,
// for the first 64 keys only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeBinaryNewsletterMetadata } from '../dist/esm/services/newsletter.js'

const buildRecord = (throwing) => {
	const record = { id: '120363123456789@newsletter', name: 'Probe Channel' }
	let beyond64Calls = 0
	for (let i = 0; i < 200; i += 1) {
		if (i === 150) {
			Object.defineProperty(record, `k${i}`, {
				enumerable: true,
				get() {
					beyond64Calls += 1
					if (throwing) throw new Error('getter boom')
					return 'filler'
				}
			})
		} else {
			record[`k${i}`] = 'filler'
		}
	}
	return { record, calls: () => beyond64Calls }
}

test('fix1670: a getter past the 64-key window is never invoked', () => {
	const built = buildRecord(false)
	const meta = decodeBinaryNewsletterMetadata(built.record)
	assert.equal(meta.id, '120363123456789@newsletter')
	assert.equal(meta.name, 'Probe Channel')
	assert.equal(built.calls(), 0)
})

test('fix1670: a throwing getter past the window does not discard the stated identity', () => {
	const built = buildRecord(true)
	const meta = decodeBinaryNewsletterMetadata(built.record)
	assert.equal(meta.id, '120363123456789@newsletter')
	assert.equal(meta.name, 'Probe Channel')
	assert.equal(built.calls(), 0)
})
