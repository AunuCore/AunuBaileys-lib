// fix328-fix1195-unallocated-surfaces.test.mjs — batch
// 3.0.28 G1 item 29 (HB-1088): six donor newsletter/proto
// surfaces were recorded as unallocated debt with no
// in-tree allocation record — hosts could not tell a
// deliberately deferred surface from an oversight, and
// nothing stopped a future change from inventing wire
// shapes for them. The allocation is now explicit: the
// spec catalog records each surface with its evidence
// grade, and the services layer exports a frozen
// registry whose guard answers a structured
// not-allocated verdict. No wire behaviour is claimed
// for any of them.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	UNALLOCATED_NEWSLETTER_SURFACES,
	assertNewsletterSurfaceAllocated,
	newsletterSurfaceStatus
} from '../dist/esm/services/newsletter-surfaces.js'

// Batch 3.0.28 feature allocation: proto-fields-128-131-kyber
// left the registry — its per-field mapping was recorded from
// the donor proto and implemented (modern content kinds +
// kyber mirror rules; see fix328-feat-* tests).
const EXPECTED_SURFACES = [
	'status-revoke-wire',
	'questions-and-polls',
	'admin-queries',
	'server-link-preview',
	'notices-opt-out-push'
]

test('fix1195: every HB-1088 surface is registered as deferred with an evidence grade', () => {
	assert.deepEqual(Object.keys(UNALLOCATED_NEWSLETTER_SURFACES).sort(), [...EXPECTED_SURFACES].sort())
	for (const name of EXPECTED_SURFACES) {
		const entry = UNALLOCATED_NEWSLETTER_SURFACES[name]
		assert.equal(entry.status, 'deferred', name)
		assert.ok(entry.evidence === 'derived' || entry.evidence === 'donor-claimed-live', `${name} evidence grade`)
		assert.ok(typeof entry.recordingOwed === 'string' && entry.recordingOwed.length > 0, `${name} recording owed`)
		assert.equal(newsletterSurfaceStatus(name), 'deferred', name)
	}

	assert.ok(Object.isFrozen(UNALLOCATED_NEWSLETTER_SURFACES))
})

test('fix1195: the guard answers a structured not-allocated verdict, never a fabricated wire shape', () => {
	for (const name of EXPECTED_SURFACES) {
		assert.throws(
			() => assertNewsletterSurfaceAllocated(name),
			(err) => err instanceof KernelError && err.code === 'service/not-allocated',
			name
		)
	}

	assert.throws(
		() => assertNewsletterSurfaceAllocated('no-such-surface'),
		(err) => err instanceof KernelError && err.code === 'service/not-allocated'
	)
	assert.equal(newsletterSurfaceStatus('no-such-surface'), undefined)
})

test('fix1195: the spec catalog carries the HB-1088 allocation record', () => {
	const catalog = readFileSync(new URL('../spec/content-catalog.md', import.meta.url), 'utf8')
	assert.ok(catalog.includes('HB-1088'), 'catalog names HB-1088')
	for (const marker of ['edit=8', '27472091235714801', 'xwa2_newsletter_link_preview', 'kyber']) {
		assert.ok(catalog.includes(marker), `catalog records ${marker}`)
	}
})
