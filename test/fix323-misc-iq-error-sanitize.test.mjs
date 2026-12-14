// fix323-misc-iq-error-sanitize.test.mjs — batch 3.0.23 G2b item 41:
// HB-1018 addendum 95 (stanza error code/text sanitised before errors).
// Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IqClient } from '../dist/esm/services/iq.js'

function makePort(handler) {
	const queries = []
	return {
		queries,
		async query(node) {
			queries.push(node)
			return handler(node, queries)
		},
		onNode() {
			return () => {}
		},
		sendNode() {},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
}

const errorResult = (code, text) => ({
	tag: 'iq',
	attrs: { type: 'error' },
	content: [{ tag: 'error', attrs: { code, text } }]
})

async function captureError(fn) {
	try {
		await fn()
	} catch (error) {
		return error
	}

	assert.fail('expected a throw')
}

test('HB-1018 addendum 95: control bytes and newlines never ride the iq error message or context', async () => {
	const hostileText = `bad\nFAKE LOG LINE\u0007\u202espoof${'x'.repeat(5000)}`
	const port = makePort(() => errorResult('401', hostileText))
	const iq = new IqClient(port)
	const error = await captureError(() => iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get' }))
	assert.equal(error.code, 'iq/error')
	assert.ok(!error.message.includes('\n'), 'no newline injection')
	assert.ok(!error.message.includes('\u0007'), 'no control byte')
	assert.ok(!error.message.includes('\u202e'), 'no bidi override')
	assert.ok(error.message.length < 600, 'message is capped')
	assert.equal(error.context.stanzaCode, '401')
	assert.ok(typeof error.context.stanzaText === 'string' && error.context.stanzaText.length <= 256)
	assert.ok(!error.context.stanzaText.includes('\n'))
})

test('HB-1018 addendum 95: a non-token error code is omitted, not surfaced verbatim', async () => {
	const port = makePort(() => errorResult('bad code\nwith spaces', 'plain failure'))
	const iq = new IqClient(port)
	const error = await captureError(() => iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get' }))
	assert.equal(error.code, 'iq/error')
	assert.equal(error.context.stanzaCode, undefined)
	assert.equal(error.context.stanzaText, 'plain failure')
})
