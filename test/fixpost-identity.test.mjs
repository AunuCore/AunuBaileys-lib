// Regression tests for HB-604: the PN-only content map must match
// spec/content-catalog.md exactly — `buttons` and `list` are catalogued
// as PN-required (interactive family), `album` follows the chat mode,
// and `rich-tag-card` has no catalog entry at all, so invariant D gives
// it no place in the map.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PN_ONLY_CONTENT_KINDS, resolveOutboundAddress } from '../dist/esm/identity/index.js'

const LID = '99887766554433@lid'
const PN = '628111@s.whatsapp.net'

test('HB-604: PN-only set is exactly the catalogued PN-required kinds', () => {
	assert.deepEqual([...PN_ONLY_CONTENT_KINDS].sort(), ['a2ui', 'buttons', 'interactive', 'list'])
})

test('HB-604: buttons and list addressed to a LID are held, and rewritten when the PN form is known', () => {
	for (const contentKind of ['buttons', 'list']) {
		const held = resolveOutboundAddress({ contentKind, address: LID })
		assert.equal(held.held, true, `${contentKind} to a LID must be held`)
		assert.equal(held.rule, 'pn-only-content-unresolved')

		const rewritten = resolveOutboundAddress({ contentKind, address: LID, alternateAddress: PN })
		assert.deepEqual(rewritten, { address: PN, rewritten: true, rule: 'pn-only-content' })
	}
})

test('HB-604: album follows the chat mode and is not held on a LID address', () => {
	const decision = resolveOutboundAddress({ contentKind: 'album', address: LID })
	assert.deepEqual(decision, { address: LID, rewritten: false })
})

test('HB-604: interactive and a2ui stay PN-only (control)', () => {
	for (const contentKind of ['interactive', 'a2ui']) {
		const decision = resolveOutboundAddress({ contentKind, address: LID })
		assert.equal(decision.held, true, `${contentKind} to a LID must be held`)
	}
})
