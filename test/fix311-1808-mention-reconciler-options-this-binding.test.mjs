// fix311-1808 — HB-775 addendum 10: MentionReconciler
// snapshotted refreshGroupParticipants/now without binding, so
// method-style options ran with the reconciler as `this` and
// their state never moved on the options object. The callbacks
// now bind to options. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'
import { MentionReconciler } from '../dist/esm/services/content.js'

const GROUP = '120363000000000002@g.us'
const INCOMPLETE = { extendedText: { text: 'halo @999888', mentions: ['999888@lid'] } }

test('fix1808: method-style refresh/now run with the options object as this', () => {
	const options = {
		identity: new IdentityMap(),
		refreshGroupParticipants() {
			this.refresh = (this.refresh ?? 0) + 1
		},
		now() {
			this.nows = (this.nows ?? 0) + 1
			return 1700000000000
		}
	}
	const reconciler = new MentionReconciler(options)
	try {
		reconciler.reconcile(INCOMPLETE, GROUP, 'pn')
		assert.equal(options.refresh, 1, 'the refresh state landed on options')
		assert.ok(options.nows >= 1, `the clock state landed on options, saw ${options.nows}`)
	} finally {
		reconciler.dispose()
	}
})
