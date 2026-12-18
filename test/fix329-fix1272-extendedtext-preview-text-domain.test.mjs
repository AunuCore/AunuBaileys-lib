// fix1272 (HB-1018 addendum 114): extendedText preview fields
// bypassed the display-text/locator domains the preview builder
// enforces — an ESC-bearing title, a bidi-bearing description
// and a tab-bearing matchedText encoded, parsed verbatim and
// relayed to the next peer.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { relayOutgoing } from '../dist/esm/services/content.js'

const codeOf = (fn) => {
	try {
		fn()
		return 'OK'
	} catch (err) {
		return err?.code ?? String(err)
	}
}

test('fix1272: encode refuses out-of-domain preview fields', () => {
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'cek https://example.com', title: 'Judul\u001b[31mMERAH' } })),
		'content/invalid-string'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'cek https://example.com', description: 'x\u202ey' } })),
		'content/invalid-string'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'cek https://example.com', matchedText: 'https://example.com/a\tb' } })),
		'content/invalid-string'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'cek https://example.com', matchedText: 'https://example.com/a b' } })),
		'content/invalid-string'
	)
})

test('fix1272: parse drops out-of-domain preview fields and relays the rest', () => {
	const inner = new ProtoWriter()
		.stringField(1, 'cek https://example.com')
		.stringField(2, 'https://example.com/a\tb')
		.stringField(5, 'x\u202ey')
		.stringField(6, 'Judul\u001b[31mMERAH')
		.finish()
	const wire = new ProtoWriter().bytesField(6, inner).finish()
	const parsed = parseMessageProto(wire).content.extendedText
	assert.equal(parsed.matchedText, undefined)
	assert.equal(parsed.description, undefined)
	assert.equal(parsed.title, undefined)
	const relayed = parseMessageProto(relayOutgoing(wire).protoBytes).content.extendedText
	assert.equal(relayed.title, undefined)
	assert.equal(relayed.matchedText, undefined)
})

test('fix1272 control: in-domain preview fields encode, parse and relay', () => {
	const input = { extendedText: { text: 'cek https://example.com', matchedText: 'https://example.com', title: 'Judul', description: 'Deskripsi biasa' } }
	const parsed = parseMessageProto(buildMessageProto(input)).content.extendedText
	assert.equal(parsed.matchedText, 'https://example.com')
	assert.equal(parsed.title, 'Judul')
	assert.equal(parsed.description, 'Deskripsi biasa')
	assert.ok(relayOutgoing(buildMessageProto(input)).protoBytes.length > 0)
})
