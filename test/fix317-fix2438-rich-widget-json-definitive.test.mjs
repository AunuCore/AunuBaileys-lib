// fix2438 (HB-1066 addendum 3): definitive failure fields
// inside the rich 3P-widget JSON at root/viewModel/
// primitive/header (and the body/CTA/toast/event layers)
// still parsed identically to the control. It now refuses
// content/rich-invalid-primitive. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseRich3pWidgetData } from '../dist/esm/services/rich-message.js'

const payload = () => ({
	viewModels: [{
		type: 'GenAISingleLayoutViewModel',
		primitives: [{
			type: 'GenAI3PExtWidgetPrimitive',
			header: { type: 'GenAI3PExtWidgetStandardHeader', title: 'Jadwal' },
			body: {
				type: 'GenAI3PExtCalendarEventList',
				events: [{ title: 'Rilis', startMs: 1700000000000, endMs: 1700003600000 }],
				cta: { type: 'GenAI3PExtWidgetCTA', label: 'Ikut' }
			},
			toast: { type: 'GenAI3PExtWidgetToast', text: 'Tersimpan' }
		}]
	}]
})
const primitive = (p) => p.viewModels[0].primitives[0]

test('fix2438 control: lawful widget JSON parses', () => {
	const facets = parseRich3pWidgetData(JSON.stringify(payload()))
	assert.deepEqual(facets.map((facet) => facet.kind), ['widgetHeader', 'widgetCalendar', 'widgetToast'])
	assert.equal(parseRich3pWidgetData(JSON.stringify({ ...payload(), error: 0 })).length, 3)
})

for (const [label, mutate] of [
	['root with an error field', (p) => { p.error = 'read failed'; return p }],
	['root with acknowledged false', (p) => { p.acknowledged = false; return p }],
	['viewModel with an error field', (p) => { p.viewModels[0].error = 'read failed'; return p }],
	['primitive with an error field', (p) => { primitive(p).error = 'read failed'; return p }],
	['header with an errors list', (p) => { primitive(p).header.errors = ['read failed']; return p }],
	['body with an error field', (p) => { primitive(p).body.error = 'read failed'; return p }],
	['cta with acknowledged false', (p) => { primitive(p).body.cta.acknowledged = false; return p }],
	['event entry with an error field', (p) => { primitive(p).body.events[0].error = 'read failed'; return p }],
	['toast with an error field', (p) => { primitive(p).toast.error = 'read failed'; return p }]
]) {
	test(`fix2438: ${label} refuses content/rich-invalid-primitive`, () => {
		assert.throws(
			() => parseRich3pWidgetData(JSON.stringify(mutate(payload()))),
			(err) => err.code === 'content/rich-invalid-primitive'
		)
	})
}

test('fix2438 contrast: error-only JSON refuses content/rich-invalid-primitive', () => {
	assert.throws(
		() => parseRich3pWidgetData(JSON.stringify({ error: 'read failed' })),
		(err) => err.code === 'content/rich-invalid-primitive'
	)
})
