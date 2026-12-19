// fix1459 (HB-795 addendum 95): the new-chat message
// capping state was push-only — no on-demand fetch
// existed. The recorded Mex query (id 27910975521856601,
// path xwa2_message_capping_info, input
// {type: 'INDIVIDUAL_NEW_CHAT_THREAD'}) now backs
// MessageCappingService.fetchNewChatMessageCap with the
// recorded status/quota derivation. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MessageCappingService, parseMessageCappingPayload } from '../dist/esm/services/message-capping.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const mexResultNode = (data) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: new TextEncoder().encode(JSON.stringify({ data })) }]
})

test('fix1459: the parser derives status, capped, warned, unlimited and remaining as recorded', () => {
	assert.deepEqual(
		parseMessageCappingPayload({ total_quota: 10, used_quota: 3, capping_status: 'NONE', cycle_timestamp: 1893456000 }),
		{ status: 'NONE', capped: false, warned: false, unlimited: false, totalQuota: 10, usedQuota: 3, remaining: 7, cycleTimestampMs: 1893456000000 }
	)
	assert.equal(parseMessageCappingPayload({ total_quota: 10, used_quota: 10, capping_status: 'CAPPED' }).capped, true)
	assert.equal(parseMessageCappingPayload({ total_quota: 10, used_quota: 10, capping_status: 'CAPPED' }).remaining, 0)
	assert.equal(parseMessageCappingPayload({ capping_status: 'FIRST_WARNING' }).warned, true)
	assert.equal(parseMessageCappingPayload({ capping_status: 'SECOND_WARNING' }).warned, true)
	// No stated total quota = unlimited; string quotas parse strictly.
	assert.deepEqual(parseMessageCappingPayload({}), { status: 'NONE', capped: false, warned: false, unlimited: true })
	assert.equal(parseMessageCappingPayload({ total_quota: '25', used_quota: '30' }).remaining, 0, 'remaining floors at 0')
})

test('fix1459: stated-but-unreadable quotas and statuses refuse, never fabricate', () => {
	assert.throws(() => parseMessageCappingPayload({ total_quota: '1.5' }), hasCode('service/invalid-response'))
	assert.throws(() => parseMessageCappingPayload({ used_quota: -1 }), hasCode('service/invalid-response'))
	assert.throws(() => parseMessageCappingPayload({ capping_status: 'SOMEWHAT' }), hasCode('service/invalid-response'))
	assert.throws(() => parseMessageCappingPayload('nope'), hasCode('service/invalid-response'))
})

test('fix1459: fetchNewChatMessageCap queries the recorded Mex operation and emits', async () => {
	const seen = []
	const emitted = []
	const port = {
		query: async (node) => {
			seen.push(node)
			return mexResultNode({
				xwa2_message_capping_info: { total_quota: 5, used_quota: 5, capping_status: 'CAPPED' }
			})
		}
	}
	const bus = { emit: (event, payload) => emitted.push([event, payload]) }
	const service = new MessageCappingService(port, bus)
	service.start()
	const state = await service.fetchNewChatMessageCap()
	assert.deepEqual(state, { status: 'CAPPED', capped: true, warned: false, unlimited: false, totalQuota: 5, usedQuota: 5, remaining: 0 })
	assert.equal(seen[0].content[0].attrs.query_id, '27910975521856601')
	assert.deepEqual(JSON.parse(new TextDecoder().decode(seen[0].content[0].content)), {
		variables: { type: 'INDIVIDUAL_NEW_CHAT_THREAD' }
	})
	assert.deepEqual(emitted, [['message-capping.update', { cap: 5, usedQuota: 5, status: 'CAPPED', capped: true, warned: false, unlimited: false, remaining: 0 }]])
	service.dispose()
	await assert.rejects(service.fetchNewChatMessageCap(), hasCode('service/disposed'))
})
