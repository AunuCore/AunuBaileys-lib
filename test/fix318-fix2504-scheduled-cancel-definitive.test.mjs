// fix2504 (HB-993 addendum 1): a lawful unschedule
// descriptor carrying definitive failure fields still
// cancelled the scheduled entry. It now refuses
// scheduled/invalid-input and the entry stays; empty
// refusal fields stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ScheduledMessageRegistry, buildUnscheduleProtocolMessage, generateRevealKey } from '../dist/esm/services/scheduled.js'

const hasCode = (code) => (err) => err && err.code === code
const CHAT = '628123456789@s.whatsapp.net'
const NOW = 1700000000

const registryWithEntry = () => {
	const registry = new ScheduledMessageRegistry()
	registry.add({ chatId: CHAT, content: { text: 'halo' }, sendAtSeconds: NOW + 3600, nowSeconds: NOW, id: 'sched-1' }, generateRevealKey())
	return registry
}

const descriptorOf = (refusal) => ({ ...buildUnscheduleProtocolMessage({ chatId: CHAT, scheduledId: 'sched-1' }), ...refusal })

test('fix2504 control: clean and empty-refusal descriptors cancel the entry', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const registry = registryWithEntry()
		assert.equal(registry.cancel(descriptorOf(refusal)), true)
		assert.equal(registry.count(CHAT), 0)
	}
})

test('fix2504: a definitive descriptor refuses scheduled/invalid-input and cancels nothing', () => {
	for (const refusal of [{ error: 'descriptor read failed' }, { acknowledged: false }, { errors: [{ message: 'descriptor read failed' }] }]) {
		const registry = registryWithEntry()
		assert.throws(() => registry.cancel(descriptorOf(refusal)), hasCode('scheduled/invalid-input'))
		assert.equal(registry.count(CHAT), 1)
		assert.equal(registry.cancel(descriptorOf({})), true)
	}
})

test('fix2504 contrast: an error-only descriptor refuses scheduled/invalid-input', () => {
	const registry = registryWithEntry()
	assert.throws(() => registry.cancel({ error: 'descriptor read failed' }), hasCode('scheduled/invalid-input'))
	assert.equal(registry.count(CHAT), 1)
})
