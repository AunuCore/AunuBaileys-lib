// fix324-send-broadcast-list-guard.test.mjs — HB-1004
// addendum 261 regression (batch 3.0.24 SEND): the broadcast
// JID list validator walked a live caller list and touched
// elements through unguarded indexed access, so a hostile
// accessor escaped as a raw throw instead of the structured
// broadcast-invalid-list refusal, and a live array could
// change under the walk. The list is now walked through the
// guarded snapshot discipline. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { broadcastJidList, validateBroadcastJidList } from '../dist/esm/services/relay-extras.js'

test('HB-1004 addendum 261: a revoked proxy list refuses structurally', () => {
	const { proxy, revoke } = Proxy.revocable(['123@broadcast'], {})
	revoke()
	assert.throws(
		() => validateBroadcastJidList(proxy),
		(error) => error.code === 'service/broadcast-invalid-list'
	)
})

test('HB-1004 addendum 261: a hostile indexed getter refuses structurally', () => {
	const hostile = ['123@broadcast']
	Object.defineProperty(hostile, '0', {
		get() {
			throw new Error('hostile getter')
		},
		configurable: true
	})
	assert.throws(
		() => validateBroadcastJidList(hostile),
		(error) => error.code === 'service/broadcast-invalid-list'
	)
})

test('HB-1004 addendum 261: a live list that mutates under the walk cannot inject entries', () => {
	const live = ['123@broadcast']
	let reads = 0
	const proxy = new Proxy(live, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				reads += 1
				if (reads === 2) target.push('not-a-jid')
			}
			return Reflect.get(target, prop, receiver)
		}
	})
	// Whatever the walk reads, the result is either the
	// snapshot spelling set or a structured refusal — never
	// a raw throw and never an unvalidated entry.
	try {
		const out = validateBroadcastJidList(proxy)
		assert.deepEqual(out, ['123@broadcast'])
	} catch (error) {
		assert.equal(error.code, 'service/broadcast-invalid-list')
	}
})

test('HB-1004 addendum 261: a hostile list refuses through the relay surface too', async () => {
	const { proxy, revoke } = Proxy.revocable(['123@broadcast'], {})
	revoke()
	let senderCalls = 0
	const sender = {
		send: async () => {
			senderCalls += 1
			return { id: 'x' }
		}
	}
	await assert.rejects(
		broadcastJidList(sender, proxy, { text: 'halo' }),
		(error) => error.code === 'service/broadcast-invalid-list'
	)
	assert.equal(senderCalls, 0, 'nothing was relayed')
})

test('HB-1004 addendum 261 control: a plain list validates and relays', async () => {
	assert.deepEqual(validateBroadcastJidList(['123@broadcast', '456@broadcast']), ['123@broadcast', '456@broadcast'])
	assert.deepEqual(validateBroadcastJidList(['123@broadcast', '123@broadcast']), ['123@broadcast'], 'duplicates dedupe, first-seen order')
	const targets = []
	const sender = {
		send: async (chatId) => {
			targets.push(chatId)
			return { id: 'x' }
		}
	}
	const out = await broadcastJidList(sender, ['123@broadcast'], { text: 'halo' })
	assert.deepEqual(out.delivered, ['123@broadcast'])
	assert.deepEqual(out.failures, [])
	assert.deepEqual(targets, ['123@broadcast'])
})
