// fix323-appstate-focus4-revoked-functions.test.mjs —
// batch 3.0.23 item 94 (HB-1004 addendum 232), F2 slice:
// typeof verdicts accepted revoked callables on the
// chats/contacts surfaces — the bus emit bind threw a raw
// TypeError out of construction, and dead port.query /
// applyPatch slots were accepted until first use. Every
// function verdict now probes liveness before bind/store.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'

const revokedFn = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const port = () => ({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })

test('HB-1004 add.232: a revoked bus emit refuses chats/contacts construction structured (no raw bind throw)', () => {
	assert.throws(() => new ChatsService(port(), { emit: revokedFn() }), hasCode('service/invalid-request'))
	assert.throws(() => new ContactsService(port(), { emit: revokedFn() }), hasCode('service/invalid-request'))
})

test('HB-1004 add.232: revoked port.query and applyPatch slots refuse construction structured', () => {
	assert.throws(() => new ContactsService({ query: revokedFn() }), hasCode('service/invalid-request'))
	assert.throws(() => new ChatsService(port(), undefined, { applyPatch: revokedFn() }), hasCode('service/invalid-request'))
	assert.throws(() => new ContactsService(port(), undefined, { applyPatch: revokedFn() }), hasCode('service/invalid-request'))
})

test('HB-1004 add.232 control: live slots construct and the services work', async () => {
	const emitted = []
	const bus = { emit: (event, payload) => emitted.push([event, payload]) }
	const patcher = { applyPatch: async () => {} }
	const chats = new ChatsService(port(), bus, patcher)
	await chats.chatModify('628222@s.whatsapp.net', { archive: true })
	assert.ok(emitted.length >= 1)
	const contacts = new ContactsService(port(), bus, patcher)
	assert.ok(contacts)
})
