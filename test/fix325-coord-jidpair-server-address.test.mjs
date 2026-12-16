// HB-1035 addendum 32 (batch 3.0.25, item 259): a bare
// server address encodes as the donor JID pair with an
// empty user. Diag. 11 proved the server accepts the form
// without regression (syncd resolved 4x, offline_batch
// delivered); addendum 38 refuted it as the ping
// discriminator, so it lands as donor alignment.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'

const pingNode = (to) => ({
	tag: 'iq',
	attrs: { id: 'v3q-0123456789abcdef01', to, type: 'get', xmlns: 'w:p' },
	content: [{ tag: 'ping', attrs: {}, content: [] }]
})

test('HB-1035 add. 32: the ping frame carries fa 00 03 for the server address', () => {
	const frame = Buffer.from(encodeNode(pingNode('s.whatsapp.net')))
	const at = frame.indexOf(Buffer.from([0xfa, 0x00, 0x03]))
	assert.ok(at >= 0, `ping bytes must contain fa 00 03, got ${frame.toString('hex')}`)
	assert.equal(frame[at - 1], 0x11, 'the JID pair follows the `to` key token')
})

test('HB-1035 add. 32: bare and @-prefixed server spellings encode identically and roundtrip', () => {
	const bare = encodeNode(pingNode('s.whatsapp.net'))
	const prefixed = encodeNode(pingNode('@s.whatsapp.net'))
	assert.deepEqual(Buffer.from(prefixed), Buffer.from(bare))
	const decoded = decodeNode(bare)
	assert.equal(decoded.attrs.to, '@s.whatsapp.net')
})

test('HB-1035 add. 32: a group-server address pairs with its own token; user JIDs are unchanged', () => {
	const group = decodeNode(encodeNode(pingNode('g.us')))
	assert.equal(group.attrs.to, '@g.us')
	const user = decodeNode(encodeNode(pingNode('628222@s.whatsapp.net')))
	assert.equal(user.attrs.to, '628222@s.whatsapp.net', 'a user JID still roundtrips as itself')
	const groupJid = decodeNode(encodeNode(pingNode('120363001@g.us')))
	assert.equal(groupJid.attrs.to, '120363001@g.us', 'a group JID still roundtrips as itself')
})
