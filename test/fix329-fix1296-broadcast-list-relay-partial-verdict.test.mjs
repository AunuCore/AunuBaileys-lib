// fix1296 (HB-1062 addendum 2): when the
// broadcast-list send failed after the distribution
// phase, the relay threw the bare send error and the
// distribution outcome vanished — the caller could not
// tell "distribution failed AND send failed" from a
// clean send failure. The send error now carries the
// partial verdict (distributedTo + failures) in its
// context, keeping its own code and message.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { BroadcastListRelay } from '../dist/esm/services/relay-extras.js'

const PEER = '628111@s.whatsapp.net'
const LIST = '123456@broadcast'

test('fix1296: broadcast-list relay surfaces the distribution failure beside a send failure', async () => {
	const sender = {
		distributeSenderKey: async () => {
			throw new KernelError('service/dist-failed', 'distribution exploded')
		},
		sendSenderKey: async () => {
			throw new KernelError('service/send-failed', 'send exploded')
		}
	}
	await assert.rejects(
		() => new BroadcastListRelay(sender).relay(LIST, [PEER], { text: 'halo' }),
		(error) => {
			assert.equal(error.code, 'service/send-failed', 'the send verdict keeps its own code')
			assert.equal(error.context?.listJid, LIST)
			assert.ok(Array.isArray(error.context?.failures), 'the partial verdict rides the error context')
			assert.equal(error.context.failures[0]?.code, 'service/dist-failed')
			assert.ok(Array.isArray(error.context?.distributedTo))
			return true
		}
	)
})

test('fix1296: a send failure after a clean distribution still names who received the key', async () => {
	const sender = {
		distributeSenderKey: async () => {},
		sendSenderKey: async () => {
			throw new KernelError('service/send-failed', 'send exploded')
		}
	}
	await assert.rejects(
		() => new BroadcastListRelay(sender).relay(LIST, [PEER], { text: 'halo' }),
		(error) => {
			assert.equal(error.code, 'service/send-failed')
			assert.deepEqual(error.context?.distributedTo, [PEER])
			assert.deepEqual(error.context?.failures, [])
			return true
		}
	)
})

test('fix1296: a successful send still returns the failures (control)', async () => {
	const sender = {
		distributeSenderKey: async () => {
			throw new KernelError('service/dist-failed', 'distribution exploded')
		},
		sendSenderKey: async () => {}
	}
	const result = await new BroadcastListRelay(sender).relay(LIST, [PEER], { text: 'halo' })
	assert.deepEqual(result.failures.map((f) => f.code), ['service/dist-failed'])
})

test('fix1296: a clean relay resolves with no failures (control)', async () => {
	const sender = {
		distributeSenderKey: async () => {},
		sendSenderKey: async () => {}
	}
	const result = await new BroadcastListRelay(sender).relay(LIST, [PEER], { text: 'halo' })
	assert.deepEqual(result.failures, [])
	assert.deepEqual(result.distributedTo, [PEER])
})
