// fix2310 (HB-858 addendum 35): a lawful BroadcastRelay
// sender object or send function carrying definitive failure
// fields was accepted and the relay sent. It now refuses
// broadcast-no-sender before any send. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'

const JIDS = ['111@broadcast']
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2310 control: a lawful sender relays', async () => {
	const result = await new BroadcastRelay({ send: async () => {} }).relay([...JIDS], { text: 'halo' })
	assert.equal(result.delivered.length, 1)
	assert.deepEqual(result.failures, [])
})

test('fix2310: a sender object with an error field refuses broadcast-no-sender', async () => {
	let sends = 0
	const sender = withFields({ send: async () => { sends += 1 } }, { error: 'sender read failed' })
	await assert.rejects(
		new BroadcastRelay(sender).relay([...JIDS], { text: 'halo' }),
		(err) => err.code === 'service/broadcast-no-sender'
	)
	assert.equal(sends, 0)
})

test('fix2310: a send function with acknowledged false refuses broadcast-no-sender', async () => {
	let sends = 0
	const send = withFields(async () => { sends += 1 }, { acknowledged: false })
	await assert.rejects(
		new BroadcastRelay({ send }).relay([...JIDS], { text: 'halo' }),
		(err) => err.code === 'service/broadcast-no-sender'
	)
	assert.equal(sends, 0)
})
