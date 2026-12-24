// fix2431 (HB-1031 addendum 5): lawful scheduled meta /
// unschedule input carrying definitive failure fields
// still built its node/descriptor. It now refuses
// scheduled/invalid-input. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildScheduledMsgMetaNode, buildUnscheduleProtocolMessage } from '../dist/esm/services/scheduled.js'

const CHAT = '628123456789@s.whatsapp.net'
const meta = () => ({ id: 'sched-1', chatId: CHAT, sendAtSeconds: 1893456000 })
const input = () => ({ chatId: CHAT, scheduledId: 'sched-1' })

test('fix2431 control: lawful meta and unschedule input build', () => {
	assert.deepEqual(buildScheduledMsgMetaNode(meta()), {
		tag: 'scheduled',
		attrs: { id: 'sched-1', to: CHAT, send_at: '1893456000' },
		content: []
	})
	assert.deepEqual(buildUnscheduleProtocolMessage(input()), { kind: 'unschedule', chatId: CHAT, scheduledId: 'sched-1' })
	assert.equal(buildScheduledMsgMetaNode({ ...meta(), error: 0 }).tag, 'scheduled')
})

for (const [label, make] of [
	['meta with an error field', () => buildScheduledMsgMetaNode({ ...meta(), error: 'read failed' })],
	['meta with acknowledged false', () => buildScheduledMsgMetaNode({ ...meta(), acknowledged: false })],
	['unschedule input with an errors list', () => buildUnscheduleProtocolMessage({ ...input(), errors: ['read failed'] })],
	['unschedule input with acknowledged false', () => buildUnscheduleProtocolMessage({ ...input(), acknowledged: false })]
]) {
	test(`fix2431: ${label} refuses scheduled/invalid-input`, () => {
		assert.throws(make, (err) => err.code === 'scheduled/invalid-input')
	})
}

test('fix2431 contrast: error-only meta and input refuse scheduled/invalid-input', () => {
	assert.throws(() => buildScheduledMsgMetaNode({ error: 'read failed' }), (err) => err.code === 'scheduled/invalid-input')
	assert.throws(() => buildUnscheduleProtocolMessage({ error: 'read failed' }), (err) => err.code === 'scheduled/invalid-input')
})
