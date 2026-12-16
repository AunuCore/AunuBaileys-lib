// fix326-b5-exports-freeze-bot-products-excluded.test.mjs — batch 3.0.26 B5
// item 86 (HB-988 addendum 8): GROUP_BOT_PRODUCTS and
// EXCLUDED_CONFIG_OPTIONS were type-frozen only — a host
// could mutate the exports away from the snapshots the
// parsers judge by. Trials fail without the fix; controls
// pin the recorded values parsing as before.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EXCLUDED_CONFIG_OPTIONS } from '../dist/esm/services/events-config.js'
import { GROUP_BOT_PRODUCTS, parseGroupNode } from '../dist/esm/services/groups.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

test('item 86: GROUP_BOT_PRODUCTS is frozen and refuses host entries', () => {
	assert.equal(Object.isFrozen(GROUP_BOT_PRODUCTS), true)
	assert.throws(() => GROUP_BOT_PRODUCTS.push('9p_Fake'), TypeError)
	assert.equal(GROUP_BOT_PRODUCTS.includes('9p_Fake'), false)
})

test('item 86: EXCLUDED_CONFIG_OPTIONS and its entries are frozen', () => {
	assert.equal(Object.isFrozen(EXCLUDED_CONFIG_OPTIONS), true)
	assert.equal(EXCLUDED_CONFIG_OPTIONS.every((entry) => Object.isFrozen(entry)), true)
	assert.throws(() => EXCLUDED_CONFIG_OPTIONS.push({ name: 'injected', reason: 'x' }), TypeError)
	assert.equal(EXCLUDED_CONFIG_OPTIONS.length, 2)
})

test('item 86 control: a recorded bot product still parses onto the roster', () => {
	const metadata = parseGroupNode(
		node('group', { id: '120363000000000111', subject: 'Grup' }, [node('participant', { jid: '628111@s.whatsapp.net', bot_product: '1p_MetaAI' })])
	)
	assert.equal(metadata.participants[0].botProduct, '1p_MetaAI')
	const fake = parseGroupNode(
		node('group', { id: '120363000000000111', subject: 'Grup' }, [node('participant', { jid: '628111@s.whatsapp.net', bot_product: '9p_Fake' })])
	)
	assert.equal(fake.participants[0].botProduct, undefined, 'an unrecorded product is never surfaced')
})
