// fix2311 (HB-858 addendum 36): lawful BroadcastListRelay
// material (sender, sendSenderKey, distributeSenderKey, the
// devices array) carrying definitive failure fields was
// accepted and used. It now takes the same-path verdict
// before any port call. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BroadcastListRelay, validateBroadcastListDevices } from '../dist/esm/services/relay-extras.js'

const LIST = '120363123456789@broadcast'
const DEVICES = ['628222:1@s.whatsapp.net', '628333@s.whatsapp.net']
const withFields = (value, fields) => Object.assign(value, fields)

const makePort = (calls, overrides = {}) => ({
	sendSenderKey: async () => { calls.push('send') },
	distributeSenderKey: async () => { calls.push('distribute') },
	retryToDevice: async () => { calls.push('retry') },
	...overrides
})

test('fix2311 control: lawful material distributes and sends', async () => {
	const calls = []
	const result = await new BroadcastListRelay(makePort(calls)).relay(LIST, [...DEVICES], { text: 'halo' })
	assert.equal(result.distributedTo.length, 2)
	assert.deepEqual(result.failures, [])
	assert.deepEqual(calls, ['distribute', 'send'])
})

test('fix2311: a sender object with an error field refuses broadcast-list-no-sender', async () => {
	const calls = []
	const sender = withFields(makePort(calls), { error: 'sender read failed' })
	await assert.rejects(
		new BroadcastListRelay(sender).relay(LIST, [...DEVICES], { text: 'halo' }),
		(err) => err.code === 'service/broadcast-list-no-sender'
	)
	assert.deepEqual(calls, [])
})

test('fix2311: a sendSenderKey function with acknowledged false refuses broadcast-list-no-sender', async () => {
	const calls = []
	const port = makePort(calls, { sendSenderKey: withFields(async () => { calls.push('send') }, { acknowledged: false }) })
	await assert.rejects(
		new BroadcastListRelay(port).relay(LIST, [...DEVICES], { text: 'halo' }),
		(err) => err.code === 'service/broadcast-list-no-sender'
	)
	assert.deepEqual(calls, [])
})

test('fix2311: a distributeSenderKey function with an error field refuses broadcast-list-no-sender', async () => {
	const calls = []
	const port = makePort(calls, { distributeSenderKey: withFields(async () => { calls.push('distribute') }, { error: 'distribution read failed' }) })
	await assert.rejects(
		new BroadcastListRelay(port).relay(LIST, [...DEVICES], { text: 'halo' }),
		(err) => err.code === 'service/broadcast-list-no-sender'
	)
	assert.deepEqual(calls, [])
})

test('fix2311: a devices array with an errors field refuses broadcast-list-invalid-devices', async () => {
	const calls = []
	const devices = withFields([...DEVICES], { errors: ['devices read failed'] })
	assert.throws(() => validateBroadcastListDevices(devices), (err) => err.code === 'service/broadcast-list-invalid-devices')
	await assert.rejects(
		new BroadcastListRelay(makePort(calls)).relay(LIST, devices, { text: 'halo' }),
		(err) => err.code === 'service/broadcast-list-invalid-devices'
	)
	assert.deepEqual(calls, [])
})

test('fix2311: a retryToDevice function with an error field refuses broadcast-list-no-sender', async () => {
	const calls = []
	const port = makePort(calls, { retryToDevice: withFields(async () => { calls.push('retry') }, { error: 'retry read failed' }) })
	await assert.rejects(
		new BroadcastListRelay(port).retry(LIST, DEVICES[0], new Uint8Array([1, 2, 3])),
		(err) => err.code === 'service/broadcast-list-no-sender'
	)
	assert.deepEqual(calls, [])
})
