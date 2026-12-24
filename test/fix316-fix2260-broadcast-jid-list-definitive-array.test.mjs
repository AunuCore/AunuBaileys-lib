// fix2260 (HB-858 addendum 34): a lawful broadcast JID list
// array carrying definitive failure fields still drove the
// relay to every list. It now refuses broadcast-invalid-list
// before any send, like a malformed list. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastRelay, validateBroadcastJidList } from '../dist/esm/services/relay-extras.js'

const JIDS = ['111@broadcast', '222@broadcast']
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2260 control: a lawful JID list validates and relays', async () => {
	assert.deepEqual(validateBroadcastJidList([...JIDS]), JIDS)
	let sends = 0
	const result = await new BroadcastRelay({ send: async () => { sends += 1 } }).relay([...JIDS], { text: 'halo' })
	assert.equal(result.delivered.length, 2)
	assert.equal(sends, 2)
})

for (const [label, list] of [
	['an error field', withFields([...JIDS], { error: 'list read failed' })],
	['acknowledged false', withFields([...JIDS], { acknowledged: false })],
	['an errors field', withFields([...JIDS], { errors: ['list read failed'] })]
]) {
	test(`fix2260: a JID list array with ${label} refuses broadcast-invalid-list`, async () => {
		assert.throws(() => validateBroadcastJidList(list), (err) => err.code === 'service/broadcast-invalid-list')
		let sends = 0
		await assert.rejects(
			new BroadcastRelay({ send: async () => { sends += 1 } }).relay(list, { text: 'halo' }),
			(err) => err.code === 'service/broadcast-invalid-list'
		)
		assert.equal(sends, 0)
	})
}
