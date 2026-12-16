// fix326-b7-appstate-broadcast — batch 3.0.26 items
// 83/84/85 (HB-729 add. 37, HB-1004 add. 312, HB-1062
// add. 1): the broadcast-list record validator ignored
// unknown keys, its participants.length read escaped
// raw, and the event derivation fabricated upserts
// from malformed actions. Trials fail without the
// fixes; controls pin healthy records/actions.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { broadcastListEventFromAction, validateBroadcastListRecord } from '../dist/esm/services/appstate.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const LIST = '120363123456789'
const MEMBER = '628222@s.whatsapp.net'

test('item 83: an unknown record key refuses instead of dropping the name', () => {
	assert.throws(() => validateBroadcastListRecord({ id: LIST, nam: 'Promo', participants: [MEMBER] }), hasCode('service/broadcast-list-invalid'))
})

test('item 83: control — a healthy record validates with its name', () => {
	assert.deepEqual(validateBroadcastListRecord({ id: LIST, name: 'Promo', participants: [MEMBER] }), {
		id: LIST,
		name: 'Promo',
		participants: [MEMBER]
	})
})

test('item 84: a throwing participants length takes the structured verdict', () => {
	const participants = new Proxy([MEMBER], {
		get(target, key, receiver) {
			if (key === 'length') {
				throw new TypeError('length boom')
			}

			return Reflect.get(target, key, receiver)
		}
	})
	assert.throws(
		() => validateBroadcastListRecord({ id: LIST, participants }),
		(err) => err instanceof KernelError && err.code === 'service/broadcast-list-invalid'
	)
})

test('item 84: control — a healthy participants list validates', () => {
	assert.deepEqual(validateBroadcastListRecord({ id: LIST, participants: [MEMBER] }).participants, [MEMBER])
})

test('item 85: malformed actions derive no broadcast-list event', () => {
	const base = { collection: 'regular', index: ['business_broadcast_list', LIST], actionField: 77, timestampMs: 1, actionInner: new Uint8Array([8, 1]) }
	assert.equal(broadcastListEventFromAction({ ...base, operation: 'SET', index: ['business_broadcast_list', LIST, 'extra'] }), undefined)
	assert.equal(broadcastListEventFromAction({ ...base, operation: 'SET', actionField: 0 }), undefined)
	assert.equal(broadcastListEventFromAction({ ...base, operation: 'SET', actionField: 1 }), undefined)
	assert.equal(broadcastListEventFromAction({ ...base, operation: 'BOGUS' }), undefined)
})

test('item 85: controls — recorded SET/REMOVE actions derive their events', () => {
	const base = { collection: 'regular', index: ['business_broadcast_list', LIST], actionField: 77, timestampMs: 1, actionInner: new Uint8Array([8, 1]) }
	assert.deepEqual(broadcastListEventFromAction({ ...base, operation: 'SET' }), { event: 'broadcast-lists.upsert', id: LIST })
	assert.deepEqual(broadcastListEventFromAction({ ...base, operation: 'REMOVE' }), { event: 'broadcast-lists.delete', id: LIST })
})
