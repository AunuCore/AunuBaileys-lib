// fix325-k-broadcast-list-sender-key.test.mjs — Batch
// 3.0.25 group K, item 46 (HB-1062): sender-key broadcast
// list relay (`<id>@broadcast` as one stanza after sender
// key distribution, the to=list/participant=device retry
// form) and the business_broadcast_list app-state schema
// (regular collection, v1, SET/REMOVE specs, upsert/delete
// event derivation). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	BUSINESS_BROADCAST_LIST_API_VERSION,
	BUSINESS_BROADCAST_LIST_COLLECTION,
	broadcastListEventFromAction,
	broadcastListRemoveSpec,
	broadcastListSetSpec,
	validateBroadcastListId,
	validateBroadcastListRecord
} from '../dist/esm/services/appstate.js'
import { BroadcastListRelay, broadcastListSend, validateBroadcastListDevices } from '../dist/esm/services/relay-extras.js'

const LIST = '120363123456789@broadcast'
const DEVICES = ['628222:1@s.whatsapp.net', '628333@s.whatsapp.net', '628222:1@s.whatsapp.net']

const fakePort = (calls, overrides = {}) => ({
	sendSenderKey: async (listJid, protoBytes, opts) => {
		calls.push(['send', listJid, protoBytes.length, opts?.messageSecret !== undefined])
	},
	distributeSenderKey: async (listJid, deviceJids) => {
		calls.push(['distribute', listJid, [...deviceJids]])
	},
	retryToDevice: async (listJid, participant, protoBytes) => {
		calls.push(['retry', listJid, participant, protoBytes.length])
	},
	...overrides
})

test('relay distributes the sender key first, then sends one stanza to the list', async () => {
	const calls = []
	const result = await broadcastListSend(fakePort(calls), LIST, DEVICES, { text: 'Halo daftar' })
	assert.equal(result.listJid, LIST)
	assert.deepEqual(result.distributedTo, ['628222:1@s.whatsapp.net', '628333@s.whatsapp.net'])
	assert.deepEqual(result.failures, [])
	assert.equal(calls[0][0], 'distribute')
	assert.deepEqual(calls[0][2], ['628222:1@s.whatsapp.net', '628333@s.whatsapp.net'])
	assert.equal(calls[1][0], 'send')
	assert.equal(calls[1][1], LIST)
	assert.equal(calls[1][2], result.protoBytes.length)
})

test('relay works through a port without distribution', async () => {
	const calls = []
	const port = fakePort(calls)
	delete port.distributeSenderKey
	const result = await new BroadcastListRelay(port).relay(LIST, DEVICES, { text: 'Halo' })
	assert.deepEqual(result.distributedTo, [])
	assert.equal(calls.length, 1)
	assert.equal(calls[0][0], 'send')
})

test('a distribution failure is recorded and the send still proceeds', async () => {
	const calls = []
	const port = fakePort(calls, {
		distributeSenderKey: async () => {
			throw new Error('distribution boom')
		}
	})
	const result = await new BroadcastListRelay(port).relay(LIST, DEVICES, { text: 'Halo' })
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].jid, LIST)
	assert.equal(calls[0][0], 'send')
})

test('retry uses the to=list, participant=device form', async () => {
	const calls = []
	const relay = new BroadcastListRelay(fakePort(calls))
	const result = await relay.retry(LIST, '628222:1@s.whatsapp.net', new Uint8Array([1, 2, 3]))
	assert.deepEqual(result, { listJid: LIST, participant: '628222:1@s.whatsapp.net' })
	assert.deepEqual(calls, [['retry', LIST, '628222:1@s.whatsapp.net', 3]])
})

test('retry refuses empty proto bytes and non-device participants', async () => {
	const relay = new BroadcastListRelay(fakePort([]))
	await assert.rejects(() => relay.retry(LIST, '628222@s.whatsapp.net', new Uint8Array(0)), (e) => e.code === 'service/broadcast-list-invalid-retry')
	await assert.rejects(() => relay.retry(LIST, '120363@g.us', new Uint8Array([1])), (e) => e.code === 'service/broadcast-list-invalid-devices')
})

test('relay refuses a non-broadcast target and a missing sender port', async () => {
	await assert.rejects(() => broadcastListSend(fakePort([]), '628222@s.whatsapp.net', DEVICES, { text: 'x' }), (e) => e.code === 'service/broadcast-invalid-list')
	await assert.rejects(() => new BroadcastListRelay().relay(LIST, DEVICES, { text: 'x' }), (e) => e.code === 'service/broadcast-list-no-sender')
	await assert.rejects(() => new BroadcastListRelay({}).relay(LIST, DEVICES, { text: 'x' }), (e) => e.code === 'service/broadcast-list-no-sender')
})

test('device validation dedupes on the full device form and refuses ghosts', () => {
	assert.deepEqual(validateBroadcastListDevices(DEVICES), ['628222:1@s.whatsapp.net', '628333@s.whatsapp.net'])
	assert.throws(() => validateBroadcastListDevices([]), (e) => e.code === 'service/broadcast-list-invalid-devices')
	assert.throws(() => validateBroadcastListDevices(['abc@s.whatsapp.net']), (e) => e.code === 'service/broadcast-list-invalid-devices')
	assert.throws(() => validateBroadcastListDevices(['status@broadcast']), (e) => e.code === 'service/broadcast-list-invalid-devices')
})

test('the app-state schema constants are the recorded ones', () => {
	assert.equal(BUSINESS_BROADCAST_LIST_COLLECTION, 'regular')
	assert.equal(BUSINESS_BROADCAST_LIST_API_VERSION, 1)
})

test('SET and REMOVE specs carry the recorded collection, version, and schema index', () => {
	const action = { actionField: 77, actionInner: new Uint8Array([8, 1]) }
	const set = broadcastListSetSpec({ id: '120363123456789', name: 'Promo', participants: ['628222@s.whatsapp.net'] }, action)
	assert.deepEqual(set, {
		collection: 'regular',
		index: ['business_broadcast_list', '120363123456789'],
		apiVersion: 1,
		operation: 'SET',
		actionField: 77,
		actionInner: new Uint8Array([8, 1])
	})
	const remove = broadcastListRemoveSpec(LIST, action)
	assert.equal(remove.operation, 'REMOVE')
	assert.deepEqual(remove.index, ['business_broadcast_list', '120363123456789'])
})

test('record validation canonicalises ids and participants, refuses ghosts', () => {
	assert.equal(validateBroadcastListId('00120363123456789@broadcast'), '120363123456789')
	assert.deepEqual(validateBroadcastListRecord({ id: LIST, participants: ['0628222@s.whatsapp.net', '628222@s.whatsapp.net'] }), {
		id: '120363123456789',
		participants: ['628222@s.whatsapp.net']
	})
	assert.throws(() => validateBroadcastListRecord({ id: 'abc', participants: ['628222@s.whatsapp.net'] }), (e) => e.code === 'service/broadcast-list-invalid')
	assert.throws(() => validateBroadcastListRecord({ id: '120363', participants: [] }), (e) => e.code === 'service/broadcast-list-invalid')
	assert.throws(() => validateBroadcastListRecord({ id: '120363', participants: ['120363@g.us'] }), (e) => e.code === 'service/broadcast-list-invalid')
})

test('spec builders refuse a missing or malformed recorded action', () => {
	assert.throws(() => broadcastListSetSpec({ id: '120363', participants: ['628222@s.whatsapp.net'] }, {}), (e) => e.code === 'service/broadcast-list-invalid')
	assert.throws(
		() => broadcastListRemoveSpec('120363', { actionField: 0, actionInner: new Uint8Array([1]) }),
		(e) => e.code === 'service/broadcast-list-invalid'
	)
})

test('applied actions derive upsert/delete events; foreign actions derive nothing', () => {
	const base = { collection: 'regular', index: ['business_broadcast_list', '120363123456789'], actionField: 77, timestampMs: 1, actionInner: new Uint8Array([8, 1]) }
	assert.deepEqual(broadcastListEventFromAction({ ...base, operation: 'SET' }), { event: 'broadcast-lists.upsert', id: '120363123456789' })
	assert.deepEqual(broadcastListEventFromAction({ ...base, operation: 'REMOVE' }), { event: 'broadcast-lists.delete', id: '120363123456789' })
	assert.equal(broadcastListEventFromAction({ ...base, operation: 'SET', index: ['archive', '628222@s.whatsapp.net'] }), undefined)
	assert.equal(broadcastListEventFromAction({ ...base, operation: 'SET', collection: 'regular_low' }), undefined)
})
