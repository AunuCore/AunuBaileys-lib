// fix332-fix1583 — batch 3.0.32 item 15 (HB-1004 addendum 371,
// run-3072): pinContentForEncode's catch probed `instanceof
// KernelError` bare, so a slot getter throwing a revoked proxy
// made the catch itself throw a raw TypeError instead of the
// content/invalid-content verdict it exists to produce. The
// catch now uses the guarded probe. Fully offline.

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

test('fix1583: a slot getter throwing a revoked proxy takes invalid-content', () => {
	const content = {}
	Object.defineProperty(content, 'text', { enumerable: true, get() { throw revoked() } })
	assert.throws(() => buildOutgoing(content), hasCode('content/invalid-content'))
})

test('fix1583 control: a slot getter throwing plainly takes invalid-content', () => {
	const content = {}
	Object.defineProperty(content, 'text', { enumerable: true, get() { throw new Error('plain') } })
	assert.throws(() => buildOutgoing(content), hasCode('content/invalid-content'))
})

test('fix1583 control: a structured throw passes through with its own code', () => {
	const content = {}
	Object.defineProperty(content, 'text', {
		enumerable: true,
		get() { throw new KernelError('content/invalid-string', 'structured refusal', {}) }
	})
	assert.throws(() => buildOutgoing(content), hasCode('content/invalid-string'))
})

test('fix1583 control: healthy text still builds', () => {
	assert.ok(buildOutgoing({ text: 'halo' }).protoBytes.length > 0)
})
