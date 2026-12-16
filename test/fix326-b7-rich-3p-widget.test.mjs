// fix326-b7-rich-3p-widget — batch 3.0.26 item 35
// (HB-1066 addendum 1): the GenAI 3P-widget primitive
// family (header / calendar list / CTA / toast under
// single, hscroll, and action-row layouts) allocated
// in the rich builder — validated, encoded into the
// unified-response JSON payload, and decodable back.
// The golden vector pins encode<->decode. Trials fail
// without the allocation (unknown primitive kinds).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildRichMessage, compileRichMessage, parseRich3pWidgetData } from '../dist/esm/services/rich-message.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const hex = (bytes) => Buffer.from(bytes).toString('hex')
const specText = readFileSync(new URL('../spec/content-catalog.md', import.meta.url), 'utf8')
const specHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(specText)
	assert.ok(match, `spec carries a real hex vector named ${name}`)
	return match[1]
}

const widgetPrimitives = [
	{ kind: 'widgetHeader', title: 'Jadwal pekan ini', subtitle: 'AunuCore' },
	{
		kind: 'widgetCalendar',
		events: [{ title: 'Rilis 3.0.26', startMs: 1700000000000, endMs: 1700003600000 }],
		ctaLabel: 'Ikut'
	},
	{ kind: 'widgetToast', text: 'Tersimpan' }
]

test('item 35: widget facets encode into the unified payload and decode back', () => {
	const built = buildRichMessage([{ kind: 'text', text: 'Ringkasan' }, ...widgetPrimitives])
	assert.deepEqual(built.deferred, [])
	assert.equal(hex(built.protoBytes), specHexFor('rich-builder-3p-widget-basic'))
	const data = built.content.aiRichResponse.unifiedResponse.data
	const parsed = JSON.parse(data)
	assert.equal(parsed.viewModels[0].type, 'GenAISingleLayoutViewModel')
	const widget = parsed.viewModels[0].primitives[0]
	assert.equal(widget.type, 'GenAI3PExtWidgetPrimitive')
	assert.equal(widget.header.type, 'GenAI3PExtWidgetStandardHeader')
	assert.equal(widget.body.type, 'GenAI3PExtCalendarEventList')
	assert.equal(widget.body.cta.type, 'GenAI3PExtWidgetCTA')
	assert.equal(widget.body.cta.label, 'Ikut')
	assert.equal('kind' in widget.body.cta, false)
	assert.equal(widget.toast.type, 'GenAI3PExtWidgetToast')
	// Golden decode: the payload parses back to the same facets.
	assert.deepEqual(parseRich3pWidgetData(data), widgetPrimitives)
	// Proto parity: the shared decoder surfaces the same payload.
	const roundTripped = parseMessageProto(built.protoBytes).content.aiRichResponse
	assert.equal(roundTripped.unifiedResponse.data, data)
	assert.equal(roundTripped.text, 'Ringkasan')
})

test('item 35: a widget-only message builds and the layouts carry their view models', () => {
	const built = buildRichMessage([
		{ kind: 'widgetLayout', layout: 'hscroll', items: [{ kind: 'widgetHeader', title: 'Geser' }] },
		{ kind: 'widgetLayout', layout: 'actionRow', items: [{ kind: 'widgetCta', label: 'Buka', ctaKind: 'LINK', state: 'READY' }] }
	])
	const parsed = JSON.parse(built.content.aiRichResponse.unifiedResponse.data)
	assert.deepEqual(
		parsed.viewModels.map((viewModel) => viewModel.type),
		['GenAIHScrollLayoutViewModel', 'GenAIActionRowLayoutViewModel']
	)
	assert.deepEqual(parseRich3pWidgetData(built.content.aiRichResponse.unifiedResponse.data), [
		{ kind: 'widgetLayout', layout: 'hscroll', items: [{ kind: 'widgetHeader', title: 'Geser' }] },
		{ kind: 'widgetLayout', layout: 'actionRow', items: [{ kind: 'widgetCta', label: 'Buka', ctaKind: 'LINK', state: 'READY' }] }
	])
	const roundTripped = parseMessageProto(built.protoBytes).content.aiRichResponse
	assert.equal(roundTripped.unifiedResponse.data, built.content.aiRichResponse.unifiedResponse.data)
})

test('item 35: controls — malformed facets and payloads refuse structured', () => {
	assert.throws(() => compileRichMessage([{ kind: 'widgetHeader', title: ' ' }]), hasCode('content/rich-invalid-primitive'))
	assert.throws(
		() => compileRichMessage([{ kind: 'widgetCalendar', events: [{ title: 'X', startMs: 10, endMs: 5 }] }]),
		hasCode('content/rich-invalid-primitive')
	)
	assert.throws(() => compileRichMessage([{ kind: 'widgetLayout', layout: 'grid', items: [{ kind: 'widgetToast', text: 'x' }] }]), hasCode('content/rich-invalid-primitive'))
	assert.throws(() => parseRich3pWidgetData('{"viewModels":[{"type":"Nope","primitives":[]}]}'), hasCode('content/rich-invalid-primitive'))
	assert.throws(() => parseRich3pWidgetData('not json'), hasCode('content/rich-invalid-primitive'))
	// Text-only compilation is unchanged.
	assert.deepEqual(compileRichMessage([{ kind: 'text', text: 'halo' }]).content, { aiRichResponse: { text: 'halo' } })
})
