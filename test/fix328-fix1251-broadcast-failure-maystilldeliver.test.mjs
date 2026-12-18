// fix328-fix1251-broadcast-failure-maystilldeliver.test.mjs
// HB-676 add.155: a BroadcastRelay failure entry dropped
// the sender verdict's mayStillDeliver context mark, so a
// lock-timeout hold that may still commit read as a
// certain failure a host would blindly retry.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'

test('fix1251: a sender verdict carrying mayStillDeliver marks the failure entry', async () => {
	const sender = {
		send: async (jid) => {
			if (jid === '111@broadcast') {
				throw new KernelError('messages/lock-timeout', 'per-chat lock held longer than bound', { lockHeld: true, mayStillDeliver: true })
			}
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast', '222@broadcast'], { text: 'halo' })
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].code, 'messages/lock-timeout')
	assert.equal(result.failures[0].mayStillDeliver, true)
	assert.deepEqual(result.delivered, ['222@broadcast'])
})

test('fix1251 control: a certain failure carries no mark', async () => {
	const sender = {
		send: async () => {
			throw new KernelError('messages/no-session', 'no session')
		}
	}
	const result = await new BroadcastRelay(sender).relay(['111@broadcast'], { text: 'halo' })
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].mayStillDeliver, undefined)
})

test('fix1251 control: the relay own timeout still marks the entry', async () => {
	const sender = { send: () => new Promise(() => {}) }
	const result = await new BroadcastRelay(sender).relay(['111@broadcast'], { text: 'halo' }, { sendTimeoutMs: 30 })
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].code, 'service/broadcast-send-timeout')
	assert.equal(result.failures[0].mayStillDeliver, true)
})
