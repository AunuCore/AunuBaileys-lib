// fix332-fix1631-newsletter-surface-name-render — HB-1004
// addendum 381 (batch 3.0.32 item 63):
// assertNewsletterSurfaceAllocated rendered the name with
// a bare String(name) — a revoked proxy or a throwing
// Symbol.toPrimitive replaced the structured
// service/not-allocated verdict with a raw throw. A
// non-string name now renders as a fixed placeholder.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { UNALLOCATED_NEWSLETTER_SURFACES, assertNewsletterSurfaceAllocated } from '../dist/esm/services/newsletter-surfaces.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('control: registered and unknown string names refuse not-allocated', () => {
	const registered = Object.keys(UNALLOCATED_NEWSLETTER_SURFACES)[0]
	assert.throws(() => assertNewsletterSurfaceAllocated(registered), hasCode('service/not-allocated'))
	assert.throws(() => assertNewsletterSurfaceAllocated('no-such-surface'), hasCode('service/not-allocated'))
})

test('revoked / hostile-primitive names still refuse not-allocated structured', () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	assert.throws(() => assertNewsletterSurfaceAllocated(proxy), hasCode('service/not-allocated'))
	const hostile = {
		[Symbol.toPrimitive]() {
			throw new Error('primitive boom')
		}
	}
	assert.throws(() => assertNewsletterSurfaceAllocated(hostile), hasCode('service/not-allocated'))
})
