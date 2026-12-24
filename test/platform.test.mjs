// L4 identity, bounded store, and L5 service-host tests.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	IdentityMap,
	classifyAddress,
	resolveOutboundAddress
} from '../dist/esm/identity/index.js'
import { BoundedMap } from '../dist/esm/store/index.js'
import { ServiceHost } from '../dist/esm/services/index.js'

test('address classification covers the server families', () => {
	assert.equal(classifyAddress('628123@s.whatsapp.net'), 'user-pn')
	assert.equal(classifyAddress('628123@lid'), 'user-lid')
	assert.equal(classifyAddress('123-456@g.us'), 'group')
	assert.equal(classifyAddress('status@broadcast'), 'broadcast')
	assert.equal(classifyAddress('123@newsletter'), 'newsletter')
	assert.equal(classifyAddress('not-an-address'), 'other')
})

test('PN-only content is rewritten from LID to the known PN form', () => {
	const decision = resolveOutboundAddress({
		contentKind: 'interactive',
		address: '628555@lid',
		alternateAddress: '628555@s.whatsapp.net'
	})
	assert.deepEqual(decision, { address: '628555@s.whatsapp.net', rewritten: true, rule: 'pn-only-content' })
})

test('PN-only content without a known PN form is kept but flagged', () => {
	const decision = resolveOutboundAddress({ contentKind: 'interactive', address: '628555@lid' })
	assert.equal(decision.address, '628555@lid')
	assert.equal(decision.rewritten, false)
	assert.equal(decision.rule, 'pn-only-content-unresolved')
})

test('ordinary content to a LID is untouched', () => {
	const decision = resolveOutboundAddress({ contentKind: 'conversation', address: '628555@lid' })
	assert.deepEqual(decision, { address: '628555@lid', rewritten: false })
})

test('identity map links both directions, strips devices, and stays bounded', () => {
	const map = new IdentityMap(2)
	map.link('628111:3@s.whatsapp.net', '628111@lid')
	assert.equal(map.pnFor('628111@lid'), '628111@s.whatsapp.net')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '628111@lid')
	map.link('628222@s.whatsapp.net', '628222@lid')
	map.link('628333@s.whatsapp.net', '628333@lid') // evicts the LRU entry (111)
	assert.equal(map.pnFor('628111@lid'), undefined)
	assert.equal(map.size, 2)
})

test('bounded map enforces its cap with LRU eviction', () => {
	const map = new BoundedMap({ maxEntries: 2 })
	map.set('a', 1)
	map.set('b', 2)
	map.get('a') // refresh a
	map.set('c', 3) // evicts b
	assert.equal(map.get('b'), undefined)
	assert.equal(map.get('a'), 1)
	assert.equal(map.size, 2)
})

test('bounded map honours TTL with an injected clock', () => {
	let now = 1000
	const map = new BoundedMap({ maxEntries: 10, ttlMs: 100, now: () => now })
	map.set('k', 'v')
	assert.equal(map.get('k'), 'v')
	now = 1200
	assert.equal(map.get('k'), undefined)
	assert.equal(map.size, 0)
})

// Batch 3.1.5 fix2142: lifecycle acks must be void or a plain
// object, so the arrows below return nothing.
test('service host isolates a failing service and disposes in reverse order', async () => {
	const order = []
	const host = new ServiceHost()
	host.register({
		name: 'good-a',
		start: () => { order.push('start-a') },
		dispose: () => { order.push('dispose-a') }
	})
	host.register({
		name: 'bad',
		start: () => {
			throw new Error('cannot start')
		},
		dispose: () => { order.push('dispose-bad') }
	})
	host.register({
		name: 'good-b',
		start: () => { order.push('start-b') },
		dispose: () => { order.push('dispose-b') }
	})
	const startFaults = await host.startAll()
	assert.equal(startFaults.length, 1)
	assert.equal(startFaults[0].service, 'bad')
	assert.equal(host.runningCount, 2)
	const disposeFaults = await host.disposeAll()
	assert.deepEqual(disposeFaults, [])
	assert.deepEqual(order, ['start-a', 'start-b', 'dispose-b', 'dispose-a'])
	assert.equal(host.runningCount, 0)
	await host.disposeAll() // idempotent
})
