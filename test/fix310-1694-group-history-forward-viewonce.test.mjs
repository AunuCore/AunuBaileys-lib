// fix310-1694-group-history-forward-viewonce.test.mjs —
// HB-795 addendum 122 (batch 3.1.0 G3 item 26): the
// group-history shareability viewOnce read judged the
// top-level slot while the kind unwrapped the forward
// chain, so forwarded view-once media entered the
// history share. The read now judges the unwrapped
// inner content. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { selectGroupHistoryMessages } from '../dist/esm/services/group-history.js'

const NOW = 1_800_000_000_000
const candidate = (id, content) => ({
	id,
	participant: '628111@s.whatsapp.net',
	fromMe: false,
	timestampMs: NOW - 1000,
	content
})

test('fix1694: forwarded view-once media never shares', () => {
	const selected = selectGroupHistoryMessages(
		[
			candidate('direct-viewonce', { image: { viewOnce: true } }),
			candidate('forward-viewonce', { forward: { content: { image: { viewOnce: true } } } }),
			candidate('double-forward-viewonce', { forward: { content: { forward: { content: { video: { viewOnce: true } } } } } }),
			candidate('forward-plain', { forward: { content: { image: {} } } }),
			candidate('direct-plain', { image: {} })
		],
		NOW
	)
	assert.deepEqual(
		selected.map((entry) => entry.id),
		['forward-plain', 'direct-plain'],
		'only non-view-once media is selected, at any forward depth'
	)
})
