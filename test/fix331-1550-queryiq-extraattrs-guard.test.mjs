// fix331-1550 — HB-1004 addendum 360: queryIq spread
// extraAttrs after the validated to/type/xmlns, so an
// extraAttrs override silently re-aimed a judged stanza
// (a get became a set to another target/namespace).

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

test('fix1550: extraAttrs cannot override the validated to/type/xmlns', async () => {
	const { iq } = makeIq()
	await assert.rejects(
		iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: { type: 'set' } }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: { to: '123@g.us' } }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: { xmlns: 'evil' } }),
		hasCode('service/invalid-request')
	)
})

test('fix1550 control: ordinary extraAttrs still ride the stanza', async () => {
	const { iq, captured } = makeIq()
	await iq.queryIq({ to: 's.whatsapp.net', type: 'get', xmlns: 'w:g2', extraAttrs: { smax_id: '35' } })
	assert.equal(captured().attrs.to, 's.whatsapp.net')
	assert.equal(captured().attrs.type, 'get')
	assert.equal(captured().attrs.xmlns, 'w:g2')
	assert.equal(captured().attrs.smax_id, '35')
})
