// fix2433 (HB-982 addendum 263): a lawful rich-menu spec
// carrying definitive failure fields at any of its seven
// layers still built the menu. It now refuses
// content/rich-menu-invalid-spec. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildRichMenu } from '../dist/esm/services/rich-menu.js'

const spec = () => ({
	header: { title: 'Halo' },
	body: { title: 'Pilih', buttons: ['A', 'B'] },
	footer: { text: 'Situs', url: 'https://example.com/' },
	cards: [{ title: 'Satu' }]
})
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2433 control: lawful spec builds', () => {
	const built = buildRichMenu(spec())
	assert.equal(built.content.interactive.bodyText, 'Pilih')
	assert.ok(built.protoBytes.length > 0)
	assert.equal(buildRichMenu({ ...spec(), error: '' }).content.interactive.bodyText, 'Pilih')
})

for (const [label, mutate] of [
	['spec with an error field', (s) => ({ ...s, error: 'read failed' })],
	['header with acknowledged false', (s) => { s.header = { ...s.header, acknowledged: false }; return s }],
	['body with an error field', (s) => { s.body = { ...s.body, error: 'read failed' }; return s }],
	['buttons list with an error field', (s) => { s.body.buttons = withFields([...s.body.buttons], { error: 'read failed' }); return s }],
	['footer with an error field', (s) => { s.footer = { ...s.footer, error: 'read failed' }; return s }],
	['cards list with acknowledged false', (s) => { s.cards = withFields([...s.cards], { acknowledged: false }); return s }],
	['card entry with an error field', (s) => { s.cards = [{ ...s.cards[0], error: 'read failed' }]; return s }]
]) {
	test(`fix2433: ${label} refuses content/rich-menu-invalid-spec`, () => {
		assert.throws(() => buildRichMenu(mutate(spec())), (err) => err.code === 'content/rich-menu-invalid-spec')
	})
}

test('fix2433 contrast: error-only spec refuses content/rich-menu-invalid-spec', () => {
	assert.throws(() => buildRichMenu({ error: 'read failed' }), (err) => err.code === 'content/rich-menu-invalid-spec')
})
