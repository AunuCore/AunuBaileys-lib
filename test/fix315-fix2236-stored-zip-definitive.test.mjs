// fix2236 (HB-957 addendum 18): buildStoredZip bundled
// entries whose array, entry record, or entry bytes
// carried a definitive refusal field. Each now refuses
// sticker-pack/invalid-zip; empty refusal fields stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStoredZip } from '../dist/esm/services/sticker-pack.js'

const BYTES = new Uint8Array([1, 2, 3, 4])
const withRefusal = (value, refusal) => {
	Object.assign(value, refusal)
	return value
}
const hasCode = (code) => (err) => err && err.code === code

for (const [label, entriesOf] of [
	['array-error', () => withRefusal([{ name: 'a.webp', bytes: BYTES }], { error: 'read failed' })],
	['entry-acknowledged-false', () => [{ name: 'a.webp', bytes: BYTES, acknowledged: false }]],
	['entry-bytes-errors-envelope', () => [{ name: 'a.webp', bytes: withRefusal(new Uint8Array(BYTES), { errors: [{ message: 'read failed' }] }) }]]
]) {
	test(`fix2236: a stored ZIP with ${label} refuses invalid-zip`, () => {
		assert.throws(() => buildStoredZip(entriesOf()), hasCode('sticker-pack/invalid-zip'))
	})
}

test('fix2236 contrast: an error-only entry keeps the invalid-zip verdict', () => {
	assert.throws(() => buildStoredZip([{ error: 'read failed' }]), hasCode('sticker-pack/invalid-zip'))
})

test('fix2236 control: clean and empty-refusal entries still build the same ZIP', () => {
	const expected = buildStoredZip([{ name: 'a.webp', bytes: BYTES }])
	assert.equal(String.fromCharCode(expected[0], expected[1]), 'PK')
	const refusal = { error: '', errors: [], acknowledged: true }
	const entries = withRefusal([{ name: 'a.webp', bytes: withRefusal(new Uint8Array(BYTES), refusal), ...refusal }], refusal)
	assert.deepEqual(buildStoredZip(entries), expected)
})
