// fix2078 (HB-849 addendum 40): fillMissingOutcomes
// fabricated 'missing' outcomes for any string participant —
// foreign-domain, newsletter and group spellings, and a
// megabyte-long jid echoed whole. Entries take the clean-
// identifier + canonical user-domain binding now. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { fillMissingOutcomes } from '../dist/esm/services/groups.js'

const invalidResponse = (err) => err.code === 'groups/invalid-response'

for (const ghost of ['abc@evil.example', '123@newsletter', '0@g.us', '00628111@s.whatsapp.net', `${'1'.repeat(1_000_000)}@s.whatsapp.net`]) {
	test(`fix2078: ghost participant ${ghost.slice(0, 24)} refuses, outcomes untouched`, () => {
		const outcomes = []
		assert.throws(() => fillMissingOutcomes(outcomes, [ghost]), invalidResponse)
		assert.deepEqual(outcomes, [])
	})
}

test('fix2078 control: canonical user participants still fill', () => {
	const outcomes = [{ jid: '628111@s.whatsapp.net', status: '200' }]
	const filled = fillMissingOutcomes(outcomes, ['628111@s.whatsapp.net', '628222@lid'])
	assert.deepEqual(filled, [
		{ jid: '628111@s.whatsapp.net', status: '200' },
		{ jid: '628222@lid', status: 'missing' }
	])
})
