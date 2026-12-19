// fix1513-server-address-token.test.mjs — HB-1035 addendum 54.
//
// Field evidence (diag.17/18, 19 Dec 2026): syncd 5/5 synced and
// every housekeeping iq resolved, but the w:p ping was never
// answered and the server closed the session at ~50s. The login
// payload is byte-identical to the healthy flight. The ping
// stanza bytes differ in exactly one place: v3 encoded the
// bare server address 's.whatsapp.net' as a JID pair with an
// empty user (fa 00 03, addendum 32), while the donor encoder
// emits the dictionary token (03) — its writeString checks the
// token dictionary before the JID path. The JID-pair form
// decodes server-side to an empty-user JID; the ping handler,
// keyed on the exact 'to' string, drops it silently while
// xmlns-routed handlers answer normally.

import assert from 'node:assert/strict'
import test from 'node:test'

import { encodeNode } from '../dist/esm/kernel/codec/encode.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')

test('the ping stanza encodes byte-identical to the donor form', () => {
	const ping = { tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p', id: 'v3q-96b1ba99269ebd6c17' }, content: [{ tag: 'ping', attrs: {} }] }
	assert.equal(hex(encodeNode(ping)), '00f80a1911030429165708fc167633712d393662316261393932363965626436633137f801f80156')
})

test('the bare server address takes its dictionary token, not a JID pair', () => {
	const node = { tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p', id: 'x' }, content: [{ tag: 'ping', attrs: {} }] }
	assert.ok(!hex(encodeNode(node)).includes('fa0003'), 'no empty-user JID pair for the bare server address')
})

test('the @-spelling keeps the JID-pair form (no token exists for it)', () => {
	const node = { tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p', id: 'x' }, content: [{ tag: 'ping', attrs: {} }] }
	assert.ok(hex(encodeNode(node)).includes('fa0003'), 'empty-user JID pair for the @ spelling')
})

test('a user JID still encodes as a JID pair', () => {
	const node = { tag: 'iq', attrs: { to: '628111@s.whatsapp.net', type: 'get', id: 'x' }, content: [{ tag: 'ping', attrs: {} }] }
	assert.ok(hex(encodeNode(node)).includes('fa'), 'JID pair present for a user address')
})
