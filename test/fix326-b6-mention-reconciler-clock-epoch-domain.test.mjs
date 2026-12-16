// Fix 3.0.26 regression tests, cluster B6-content item 126
// (HB-974 addendum 65): the reconciler clock accepted any
// finite reading — a far-future stamp (9e15) stored in the
// group-refresh throttle table made every later sane
// reading look throttled, killing group refresh until the
// stamp's year arrived. Readings outside the epoch-ms
// domain now degrade to the wall clock.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'
import { MentionReconciler } from '../dist/esm/services/content.js'

const GROUP = '120363000000000002@g.us'
const INCOMPLETE = { extendedText: { text: 'halo @999888', mentions: ['999888@lid'] } }

test('HB-974 add.65: a far-future first reading does not poison the throttle', () => {
	const identity = new IdentityMap()
	let refreshes = 0
	let call = 0
	const t0 = Date.now()
	const reconciler = new MentionReconciler({
		identity,
		refreshGroupParticipants: () => {
			refreshes += 1
		},
		now: () => {
			call += 1
			return call === 1 ? 9e15 : t0 + 700_000
		}
	})
	reconciler.reconcile(INCOMPLETE, GROUP, 'pn')
	assert.equal(refreshes, 1)
	reconciler.reconcile(INCOMPLETE, GROUP, 'pn')
	assert.equal(refreshes, 2, 'the sane later reading refreshes again — the far-future stamp was never stored')
	reconciler.dispose()
})

test('HB-974 add.65: non-finite and negative readings degrade to the wall clock', () => {
	const identity = new IdentityMap()
	let refreshes = 0
	let call = 0
	const reconciler = new MentionReconciler({
		identity,
		refreshGroupParticipants: () => {
			refreshes += 1
		},
		now: () => {
			call += 1
			return call === 1 ? Number.NaN : -5
		}
	})
	reconciler.reconcile(INCOMPLETE, GROUP, 'pn')
	assert.equal(refreshes, 1, 'the wall clock answered, so the first refresh ran')
	reconciler.reconcile(INCOMPLETE, GROUP, 'pn')
	assert.equal(refreshes, 1, 'the wall-clock stamp throttles the immediate second refresh')
	reconciler.dispose()
})
