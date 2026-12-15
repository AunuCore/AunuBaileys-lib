// fix323-send-revoked-function-verdicts.test.mjs — HB-1004
// addendum 227 regression.
//
// typeof answers 'function' for a revoked function proxy, so
// the newsletter-status construction checks accepted one and
// the first call detonated raw inside the service. Construction
// now probes liveness (a guarded prototype read) and refuses a
// revoked function with the structured invalid-port verdict.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusReceiver, ChannelStatusService, makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'

const revokedFunction = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const expectInvalidPort = (fn, label) => {
	assert.throws(fn, (err) => err?.code === 'newsletter-status/invalid-port', label)
}

test('HB-1004 addendum 227: ChannelStatusReceiver refuses a revoked onNode at construction', () => {
	expectInvalidPort(() => new ChannelStatusReceiver({ onNode: revokedFunction() }), 'revoked onNode')
	// HB-975 addendum 66 (batch 3.0.24): sendNode is judged at
	// construction too, so the live control carries both slots.
	const receiver = new ChannelStatusReceiver({ onNode: () => () => {}, sendNode: () => {} })
	assert.ok(receiver !== undefined, 'control: live onNode+sendNode construct')
})

test('HB-1004 addendum 227: ChannelStatusService refuses revoked port functions at construction', () => {
	expectInvalidPort(
		() => new ChannelStatusService({ sendNode: revokedFunction() }, async () => ({})),
		'revoked sendNode'
	)
	assert.throws(
		() => new ChannelStatusService({ sendNode: async () => {} }, revokedFunction()),
		(err) => err?.code === 'newsletter-status/invalid-input',
		'revoked fetchMetadata'
	)
	const service = new ChannelStatusService({ sendNode: async () => {} }, async () => ({}))
	assert.ok(service !== undefined, 'control: live functions construct')
})

test('HB-1004 addendum 227: the sender factory refuses revoked port functions at construction', () => {
	expectInvalidPort(() => makeNewsletterStatusSender({ sendNode: revokedFunction(), query: async () => ({}) }), 'revoked sendNode')
	expectInvalidPort(() => makeNewsletterStatusSender({ sendNode: async () => {}, query: revokedFunction() }), 'revoked query')
	const sender = makeNewsletterStatusSender({ sendNode: async () => {}, query: async () => ({}) })
	assert.ok(sender !== undefined, 'control: live functions construct')
})
