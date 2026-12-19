// fix1518 — HB-631 addendum 29: fetchStatuses returned
// the copies it retained while walking a host
// iterable, so a generator clearing or replacing
// entries mid-walk left the result naming posts the
// store no longer holds, or holding superseded text.
// The result is now reconciled against the store as
// it stands when the walk ends.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeStatusStore } from '../dist/esm/services/status-store.js'

const msg = (id, text) => ({ chatId: 'status@broadcast', id, from: '628111@s.whatsapp.net', timestamp: 1000, content: { kind: 'text', text } })

test('control: plain fetch returns the batch', () => {
	const store = makeStatusStore()
	const result = store.fetchStatuses([msg('s1', 'one'), msg('s2', 'two')])
	assert.deepEqual(result.map((e) => e.id), ['s1', 's2'])
	assert.equal(store.size, 2)
})

test('clear mid-walk drops the cleared entries from the result', () => {
	const store = makeStatusStore()
	function* gen() {
		yield msg('s1', 'one')
		store.clear()
		yield msg('s2', 'two')
	}
	const result = store.fetchStatuses(gen())
	assert.deepEqual(result.map((e) => e.id), ['s2'])
	assert.deepEqual(store.getStatuses('628111@s.whatsapp.net').map((e) => e.id), ['s2'])
})

test('replace mid-walk answers with the current text', () => {
	const store = makeStatusStore()
	function* gen() {
		yield msg('s1', 'old')
		store.saveStatus(msg('s1', 'new'))
		yield msg('s2', 'two')
	}
	const result = store.fetchStatuses(gen())
	assert.equal(result.find((e) => e.id === 's1')?.content?.text, 'new')
	assert.equal(store.getStatuses('628111@s.whatsapp.net').find((e) => e.id === 's1')?.content?.text, 'new')
})
