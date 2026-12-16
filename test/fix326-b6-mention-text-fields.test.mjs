// Fix 3.0.26 regression tests, cluster B6-content item 44
// (HB-740 addendum 1): mention reconciliation rewrote the
// mention list but left several encoded display-text fields
// unscanned — interactive headerSubtitle/footerText, the
// buttons and list footerText, list section/row text, and
// carousel card text kept their old @digits while the list
// moved, manufacturing the mismatch reconciliation exists
// to remove.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'
import { reconcileMentions } from '../dist/esm/services/content.js'

const identity = () => {
	const map = new IdentityMap()
	map.link('628222@s.whatsapp.net', '999888@lid')
	return map
}

test('HB-740 add.1: interactive headerSubtitle and footerText ride the rewrite', () => {
	const reconciled = reconcileMentions(
		{
			interactive: {
				bodyText: 'halo',
				headerSubtitle: 'sub @999888',
				footerText: 'cek @999888 ya',
				mentions: ['999888@lid'],
				buttons: [{ name: 'quick_reply', paramsJson: '{"id":"a"}' }]
			}
		},
		identity(),
		'pn'
	)
	assert.equal(reconciled.interactive.headerSubtitle, 'sub @628222')
	assert.equal(reconciled.interactive.footerText, 'cek @628222 ya')
	assert.deepEqual(reconciled.interactive.mentions, ['628222@s.whatsapp.net'])
})

test('HB-740 add.1: buttons footerText rides the rewrite', () => {
	const reconciled = reconcileMentions(
		{
			buttons: {
				contentText: 'pilih',
				footerText: 'untuk @999888',
				mentions: ['999888@lid'],
				buttons: [{ buttonId: 'a', displayText: 'A' }]
			}
		},
		identity(),
		'pn'
	)
	assert.equal(reconciled.buttons.footerText, 'untuk @628222')
	assert.deepEqual(reconciled.buttons.mentions, ['628222@s.whatsapp.net'])
})

test('HB-740 add.1: list footerText, section titles and row text ride the rewrite', () => {
	const reconciled = reconcileMentions(
		{
			list: {
				title: 'Menu',
				buttonText: 'Buka',
				footerText: 'ft @999888',
				mentions: ['999888@lid'],
				sections: [
					{
						title: 'Bagian @999888',
						rows: [{ title: 'Baris @999888', description: 'desc @999888', rowId: 'r1' }]
					}
				]
			}
		},
		identity(),
		'pn'
	)
	assert.equal(reconciled.list.footerText, 'ft @628222')
	assert.equal(reconciled.list.sections[0].title, 'Bagian @628222')
	assert.equal(reconciled.list.sections[0].rows[0].title, 'Baris @628222')
	assert.equal(reconciled.list.sections[0].rows[0].description, 'desc @628222')
	assert.deepEqual(reconciled.list.mentions, ['628222@s.whatsapp.net'])
})

test('HB-740 add.1: carousel cards reconcile in their own mention context', () => {
	const reconciled = reconcileMentions(
		{
			interactive: {
				bodyText: 'utama',
				mentions: [],
				cards: [
					{
						bodyText: 'kartu @999888',
						footerText: 'kaki @999888',
						mentions: ['999888@lid'],
						buttons: [{ name: 'quick_reply', paramsJson: '{"id":"c"}' }]
					}
				]
			}
		},
		identity(),
		'pn'
	)
	assert.equal(reconciled.interactive.cards[0].bodyText, 'kartu @628222')
	assert.equal(reconciled.interactive.cards[0].footerText, 'kaki @628222')
	assert.deepEqual(reconciled.interactive.cards[0].mentions, ['628222@s.whatsapp.net'])
})
