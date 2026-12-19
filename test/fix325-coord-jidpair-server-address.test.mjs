// HB-1035 addendum 54 (superseding addendum 32): a bare
// server address encodes as its dictionary token — the
// donor encoder checks tokens before the JID path. The
// addendum-32 JID-pair form is what the server ping
// handler drops (diag.17/18 field captures).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'

const pingNode = (to) => ({
	tag: 'iq',
	attrs: { id: 'v3q-0123456789abcdef01', to, type: 'get', xmlns: 'w:p' },
	content: [{ tag: 'ping', attrs: {}, content: [] }]
})

test('HB-1035 add. 54: the ping frame carries the server token 03 for the bare address', () => {
	const frame = Buffer.from(encodeNode(pingNode('s.whatsapp.net')))
	const at = frame.indexOf(Buffer.from([0x11, 0x03]))
	assert.ok(at >= 0, `ping bytes must contain 11 03, got ${frame.toString('hex')}`)
	assert.ok(frame.indexOf(Buffer.from([0xfa, 0x00, 0x03])) < 0, 'no empty-user JID pair for the bare spelling')
})

test('HB-1035 add. 54: bare and @-prefixed server spellings keep their donor forms', () => {
	const bare = encodeNode(pingNode('s.whatsapp.net'))
	const prefixed = encodeNode(pingNode('@s.whatsapp.net'))
	assert.notDeepEqual(Buffer.from(prefixed), Buffer.from(bare))
	assert.equal(decodeNode(bare).attrs.to, 's.whatsapp.net')
	assert.equal(decodeNode(prefixed).attrs.to, '@s.whatsapp.net')
})

test('HB-1035 add. 54: a bare group-server address takes its token; user JIDs are unchanged', () => {
	const group = decodeNode(encodeNode(pingNode('g.us')))
	assert.equal(group.attrs.to, 'g.us')
	const user = decodeNode(encodeNode(pingNode('628222@s.whatsapp.net')))
	assert.equal(user.attrs.to, '628222@s.whatsapp.net', 'a user JID still roundtrips as itself')
	const groupJid = decodeNode(encodeNode(pingNode('120363001@g.us')))
	assert.equal(groupJid.attrs.to, '120363001@g.us', 'a group JID still roundtrips as itself')
})
