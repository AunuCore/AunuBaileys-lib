// fix323-presence-name-strip-empty.test.mjs — batch 3.0.23
// item 31 (HB-914 addendum 11): a presence name that stripped to
// empty ('@') departed as name="" present-but-empty. The name is
// now stripped first and rides only when a usable name remains,
// bound to the creds name length/control class for custom ports.
// Trials fail without the fix; controls pin ordinary names.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PresenceService } from '../dist/esm/services/presence.js'

const ME = '628111@s.whatsapp.net'

const announcedNameFor = async (name) => {
	const sent = []
	const port = {
		onNode() {
			return () => {}
		},
		sendNode(node) {
			sent.push(node)
		},
		creds() {
			return { me: { id: ME, name } }
		}
	}
	const service = new PresenceService(port, { emit() {} })
	await service.sendPresenceUpdate('available')
	assert.equal(sent.length, 1)
	return sent[0].attrs.name
}

test('item 31: a name that strips to empty departs without the name attribute', async () => {
	assert.equal(await announcedNameFor('@'), undefined)
	assert.equal(await announcedNameFor('@@@'), undefined)
	assert.equal(await announcedNameFor(' @ '), undefined)
})

test('item 31: an overlong or control-carrying custom-port name departs without the attribute', async () => {
	assert.equal(await announcedNameFor('x'.repeat(2000)), undefined)
	assert.equal(await announcedNameFor('Aunu\nCore'), undefined)
	assert.equal(await announcedNameFor('Aunu\u200bCore'), undefined)
})

test('item 31 control: an ordinary name still announces, stripped of @', async () => {
	assert.equal(await announcedNameFor('Tester'), 'Tester')
	assert.equal(await announcedNameFor('Aunu@Test'), 'AunuTest')
	assert.equal(await announcedNameFor(undefined), undefined)
})
