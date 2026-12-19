// fix331-1551 — HB-982 addendum 188: queryIq extraAttrs
// entries and the to/xmlns fields carried no bounds
// (5,000 entries, a 100,000-char value rode the stanza).

import assert from 'node:assert/strict'
import test from 'node:test'

import { IqClient } from '../dist/esm/services/iq.js'

const makeIq = () => {
	let captured
	const port = {
		query: async (node) => {
			captured = node
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		}
	}
	return { iq: new IqClient(port), captured: () => captured }
}

const hasCode = (code) => (err) => err && err.code === code

test('fix1551: an extraAttrs flood refuses structured', async () => {
	const { iq } = makeIq()
	const many = {}
	for (let i = 0; i < 5000; i += 1) many[`k${i}`] = 'v'
	await assert.rejects(
		iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: many }),
		hasCode('service/invalid-request')
	)
})

test('fix1551: an overlong extraAttrs value or key refuses structured', async () => {
	const { iq } = makeIq()
	await assert.rejects(
		iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: { big: 'y'.repeat(100000) } }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: { ['k'.repeat(500)]: 'v' } }),
		hasCode('service/invalid-request')
	)
})

test('fix1551: overlong to/xmlns fields refuse structured', async () => {
	const { iq } = makeIq()
	await assert.rejects(iq.queryIq({ to: 'x'.repeat(100000), type: 'get', xmlns: 'w:g2' }), hasCode('service/invalid-request'))
	await assert.rejects(iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'x'.repeat(100000) }), hasCode('service/invalid-request'))
})

test('fix1551 control: an in-bound request still departs', async () => {
	const { iq, captured } = makeIq()
	const attrs = {}
	for (let i = 0; i < 64; i += 1) attrs[`k${i}`] = 'v'
	await iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: attrs })
	assert.equal(Object.keys(captured().attrs).length, 64 + 3)
})
