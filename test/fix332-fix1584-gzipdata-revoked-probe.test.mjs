// fix332-fix1584 — batch 3.0.32 item 16 (HB-1004 addendum 372,
// run-3072): the unified-response validation probed gzipData with
// a bare `instanceof Uint8Array`, so a revoked proxy threw a raw
// TypeError instead of the content/invalid-rich verdict a
// wrong-typed value takes. The probe is guarded now. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'

const revoked = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const build = (gzipData) => buildOutgoing({ aiRichResponse: { text: 'hi', unifiedResponse: { gzipData } } })

test('fix1584: revoked gzipData takes invalid-rich, never a raw TypeError', () => {
	assert.throws(() => build(revoked()), hasCode('content/invalid-rich'))
})

test('fix1584 control: wrong-typed and empty gzipData take invalid-rich', () => {
	assert.throws(() => build(42), hasCode('content/invalid-rich'))
	assert.throws(() => build(new Uint8Array(0)), hasCode('content/invalid-rich'))
})

test('fix1584 control: healthy gzipData builds', () => {
	assert.ok(build(new Uint8Array([1, 2])).protoBytes.length > 0)
})
