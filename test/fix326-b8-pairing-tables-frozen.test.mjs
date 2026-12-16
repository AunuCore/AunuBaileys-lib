// fix326-b8-pairing-tables-frozen.test.mjs — HB-988
// addendum 7 (batch 3.0.26 item 66): PAIRING_STATES and
// PAIRING_EVENTS were exported unfrozen (`as const` binds
// only the type) — a JS host could push/splice the shared
// vocabulary every live consumer reads. Both tables are
// now frozen, like PAIRING_TRANSITIONS. Fails when the fix
// is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PAIRING_EVENTS, PAIRING_STATES, PAIRING_TRANSITIONS } from '../dist/esm/kernel/session/index.js'

test('HB-988 add.7: the exported pairing tables are frozen', () => {
	assert.equal(Object.isFrozen(PAIRING_STATES), true)
	assert.equal(Object.isFrozen(PAIRING_EVENTS), true)
	assert.equal(Object.isFrozen(PAIRING_TRANSITIONS), true)
	assert.throws(() => PAIRING_STATES.push('bogus'), TypeError)
	assert.throws(() => PAIRING_EVENTS.push('bogus'), TypeError)
	assert.equal(PAIRING_STATES.includes('bogus'), false)
	assert.equal(PAIRING_EVENTS.includes('bogus'), false)
})
