// fix326-b8-hosted-lock-forms.test.mjs — HB-556 addendum
// 7 (batch 3.0.26 item 160): with no LID link learned, the
// hosted and plain spellings of one peer produced disjoint
// lock/bookkeeping form sets — pnFor/lidFor answered only
// through a learned link, so '123@hosted' yielded no
// alternate and took a different send lock from
// '123@s.whatsapp.net'. The identity map now answers the
// same-class folded form with no link needed, so form
// sets built from its alternates intersect across
// spellings. (The messages.ts lock-set residue is the
// coordinator's: it consumes these alternates unchanged.)
// Fails when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { IdentityMap } from '../dist/esm/identity/index.js'

test('HB-556 add.7: pnFor folds a hosted spelling with no link learned', () => {
	const identity = new IdentityMap()
	assert.equal(identity.pnFor('628111@hosted'), '628111@s.whatsapp.net')
	assert.equal(identity.pnFor('628111:5@hosted'), '628111@s.whatsapp.net')
	assert.equal(identity.pnFor('628111@s.whatsapp.net'), '628111@s.whatsapp.net')
})

test('HB-556 add.7: lidFor folds a hosted.lid spelling with no link learned', () => {
	const identity = new IdentityMap()
	assert.equal(identity.lidFor('111222@hosted.lid'), '111222@lid')
	assert.equal(identity.lidFor('111222@lid'), '111222@lid')
})

test('HB-556 add.7: form sets from the alternates intersect across spellings', () => {
	const identity = new IdentityMap()
	const formsOf = (jid) => {
		const forms = new Set([jid])
		const pn = identity.pnFor(jid)
		if (pn !== undefined) {
			forms.add(pn)
		}

		const lid = identity.lidFor(jid)
		if (lid !== undefined) {
			forms.add(lid)
		}

		return forms
	}
	const hosted = formsOf('628111@hosted')
	const plain = formsOf('628111@s.whatsapp.net')
	assert.ok([...hosted].some((form) => plain.has(form)), 'hosted and plain form sets must share a lock form')
})

test('HB-556 add.7 control: cross-class answers still require a learned link', () => {
	const identity = new IdentityMap()
	assert.equal(identity.lidFor('628111@s.whatsapp.net'), undefined)
	assert.equal(identity.pnFor('111222@lid'), undefined)
	identity.link('628111@s.whatsapp.net', '111222@lid')
	assert.equal(identity.lidFor('628111@hosted'), '111222@lid')
	assert.equal(identity.pnFor('111222@hosted.lid'), '628111@s.whatsapp.net')
})
