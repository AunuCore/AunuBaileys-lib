// fix332-fix1585 — batch 3.0.32 item 17 (HB-982 addendum 192,
// run-3072): the pinned interactive bodyText/headerTitle reads
// judged type and lone surrogates only, skipping the per-string
// cap of 262144 that reqString/optString enforce on their
// siblings — a 300000-character bodyText encoded whole while an
// extendedText of the same size refused. Both fields now take
// the same cap. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'

const CAP = 262_144
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('fix1585: an over-cap bodyText refuses with invalid-string', () => {
	assert.throws(
		() => buildOutgoing({ interactive: { bodyText: 'x'.repeat(300_000), buttons: [{ name: 'cta_call', paramsJson: '{"display_text":"T","id":"c1"}' }] } }),
		hasCode('content/invalid-string')
	)
})

test('fix1585: an over-cap headerTitle refuses with invalid-string', () => {
	assert.throws(
		() => buildOutgoing({ interactive: { headerTitle: 'x'.repeat(300_000), bodyText: 'halo' } }),
		hasCode('content/invalid-string')
	)
})

test('fix1585 control: bodyText at the cap still builds', () => {
	const built = buildOutgoing({ interactive: { bodyText: 'x'.repeat(CAP) } })
	assert.ok(built.protoBytes.length > CAP)
})

test('fix1585 control: an over-cap extendedText still refuses', () => {
	assert.throws(() => buildOutgoing({ extendedText: { text: 'x'.repeat(300_000) } }), hasCode('content/invalid-string'))
})
