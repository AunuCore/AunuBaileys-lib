// fix2430 (HB-795 addendum 162): a lawful message-capping
// payload, session port, query slot, bus or emit slot
// carrying definitive failure fields was still read or
// bound as success. It now refuses the invalid-response /
// invalid-port verdict of its own path. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MessageCappingService, parseMessageCappingPayload } from '../dist/esm/services/message-capping.js'

const payload = () => ({ total_quota: 10, used_quota: 3, capping_status: 'CAPPED' })
const port = () => ({ query: async () => ({}) })
const bus = () => ({ emit: () => {} })
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2430 control: lawful payload and ports parse and construct', () => {
	const state = parseMessageCappingPayload(payload())
	assert.equal(state.status, 'CAPPED')
	assert.equal(state.remaining, 7)
	assert.equal(parseMessageCappingPayload({ ...payload(), error: 0 }).remaining, 7)
	assert.equal(parseMessageCappingPayload({ ...payload(), errors: [] }).remaining, 7)
	assert.ok(new MessageCappingService(port(), bus()))
})

for (const [label, mutate] of [
	['payload with an error field', () => parseMessageCappingPayload({ ...payload(), error: 'read failed' })],
	['payload with acknowledged false', () => parseMessageCappingPayload({ ...payload(), acknowledged: false })],
	['payload with an errors list', () => parseMessageCappingPayload({ ...payload(), errors: ['read failed'] })],
	['error-only payload', () => parseMessageCappingPayload({ error: 'read failed' })]
]) {
	test(`fix2430: ${label} refuses service/invalid-response`, () => {
		assert.throws(mutate, (err) => err.code === 'service/invalid-response')
	})
}

for (const [label, make] of [
	['port with an error field', () => new MessageCappingService({ ...port(), error: 'read failed' }, bus())],
	['query slot with an error field', () => new MessageCappingService({ query: withFields(async () => ({}), { error: 'read failed' }) }, bus())],
	['bus with acknowledged false', () => new MessageCappingService(port(), { ...bus(), acknowledged: false })],
	['emit slot with an error field', () => new MessageCappingService(port(), { emit: withFields(() => {}, { error: 'read failed' }) })]
]) {
	test(`fix2430: ${label} refuses service/invalid-port`, () => {
		assert.throws(make, (err) => err.code === 'service/invalid-port')
	})
}

test('fix2430 contrast: error-only bus refuses service/invalid-port', () => {
	assert.throws(() => new MessageCappingService(port(), { error: 'read failed' }), (err) => err.code === 'service/invalid-port')
})
