// fix328-fix1252-broadcast-list-distribution-maystilldeliver.test.mjs
// HB-676 add.156: a BroadcastListRelay distribution
// timeout recorded a certain failure with no
// mayStillDeliver mark, inviting a retry to a device
// that may already hold the distribution.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { BroadcastListRelay } from '../dist/esm/services/relay-extras.js'

const PN = '628222@s.whatsapp.net'

test('fix1252: a distribution timeout marks the failure entry', async () => {
	const sender = {
		sendSenderKey: async () => {},
		distributeSenderKey: () => new Promise(() => {}),
		retryToDevice: async () => {}
	}
	const result = await new BroadcastListRelay(sender).relay('111@broadcast', [PN], { text: 'halo' }, { sendTimeoutMs: 30 })
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].code, 'service/sender-timeout')
	assert.equal(result.failures[0].mayStillDeliver, true)
	assert.deepEqual(result.distributedTo, [])
})

test('fix1252: a distribution verdict carrying the mark inherits it', async () => {
	const sender = {
		sendSenderKey: async () => {},
		distributeSenderKey: async () => {
			throw new KernelError('session/send-timeout', 'send timed out', { mayStillDeliver: true })
		},
		retryToDevice: async () => {}
	}
	const result = await new BroadcastListRelay(sender).relay('111@broadcast', [PN], { text: 'halo' })
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].mayStillDeliver, true)
})

test('fix1252 control: a successful distribution records no failure', async () => {
	const sender = {
		sendSenderKey: async () => {},
		distributeSenderKey: async () => {},
		retryToDevice: async () => {}
	}
	const result = await new BroadcastListRelay(sender).relay('111@broadcast', [PN], { text: 'halo' }, { sendTimeoutMs: 30 })
	assert.equal(result.failures.length, 0)
	assert.deepEqual(result.distributedTo, [PN])
})
