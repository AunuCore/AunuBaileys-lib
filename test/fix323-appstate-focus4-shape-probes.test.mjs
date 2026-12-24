// fix323-appstate-focus4-shape-probes.test.mjs — batch
// 3.0.23 item 93 (HB-1004 addendum 231), F2 slice:
// Array.isArray probes on revoked proxies threw raw
// TypeErrors from the contacts/iq/chats constructors,
// onWhatsApp, the app-state key-material gate and the iq
// child walk. Guarded probes now answer false, so each
// site's structured refusal (or the walk's no-children
// verdict) speaks.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { IqClient, childrenNamed } from '../dist/esm/services/iq.js'

const revoked = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const port = () => ({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })

test('HB-1004 add.231: revoked port/bus/patcher shapes refuse construction structured', () => {
	assert.throws(() => new IqClient(revoked({})), hasCode('service/invalid-request'))
	assert.throws(() => new ContactsService(revoked({})), hasCode('service/invalid-request'))
	assert.throws(() => new ContactsService(port(), revoked({})), hasCode('service/invalid-request'))
	assert.throws(() => new ContactsService(port(), undefined, revoked({})), hasCode('service/invalid-request'))
	assert.throws(() => new ChatsService(revoked({})), hasCode('service/invalid-request'))
	assert.throws(() => new ChatsService(port(), revoked({})), hasCode('service/invalid-request'))
	assert.throws(() => new ChatsService(port(), undefined, revoked({})), hasCode('service/invalid-request'))
})

test('HB-1004 add.231: onWhatsApp refuses a revoked numbers array structured', async () => {
	const contacts = new ContactsService(port())
	await assert.rejects(() => contacts.onWhatsApp(revoked([])), hasCode('service/invalid-request'))
	await assert.rejects(() => contacts.onWhatsApp('628123'), hasCode('service/invalid-request'))
})

// fix2127: an unreadable key-material record (the definitive-field
// read throws on the revoked proxy) now takes the fail-closed
// provider-failed verdict, not requires-app-state-keys.
test('HB-1004 add.231: a revoked key-material record takes the provider-failed verdict', () => {
	const patcher = new AppStatePatcher(port(), { keys: () => revoked({}) })
	assert.throws(
		() =>
			patcher.buildPatchNode({
				collection: 'regular_low',
				index: ['favorites'],
				apiVersion: 5,
				operation: 'SET',
				actionField: 56,
				actionInner: new Uint8Array([1])
			}),
		hasCode('service/app-state-provider-failed')
	)
})

test('HB-1004 add.231: the iq child walk answers no-children for revoked content instead of throwing raw', () => {
	assert.deepEqual(childrenNamed({ tag: 'iq', attrs: {}, content: revoked([]) }, 'sync'), [])
	assert.deepEqual(
		childrenNamed({ tag: 'iq', attrs: {}, content: [{ tag: 'sync', attrs: {}, content: [] }, revoked({ tag: 'sync', attrs: {} })] }, 'sync').length,
		1
	)
})
