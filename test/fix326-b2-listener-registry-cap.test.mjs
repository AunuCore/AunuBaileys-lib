// Fix 3.0.26 regression tests — HB-795 addendum 64 (item
// 144): the bus listener registry and the client's onNode
// registry had owners and dispose-to-zero, but no bound
// during their life — 5,000 distinct bus events registered
// without a refusal. Both registries now carry written caps
// with structured refusals; refcounted repeat subscriptions
// stay legal at the caps. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { makeClient, makeRig } from './helpers/fix326-b2-rig.mjs'

const isBusLimit = (err) => err instanceof KernelError && err.code === 'bus/listener-limit'
const isNodeLimit = (err) => err !== null && typeof err === 'object' && err.code === 'session/node-handler-limit'

test('HB-795 add. 64: the bus refuses a distinct event past its cap', () => {
	const bus = new TypedBus()
	for (let i = 0; i < 1024; i++) {
		bus.on(`event-${i}`, () => {})
	}

	assert.equal(bus.listenerCount(), 1024)
	assert.throws(() => bus.on('event-1024', () => {}), isBusLimit)
	bus.dispose()
	assert.equal(bus.listenerCount(), 0)
})

test('HB-795 add. 64: the bus refuses a handler past the per-event cap, repeats stay legal', () => {
	const bus = new TypedBus()
	const shared = () => {}
	for (let i = 0; i < 256; i++) {
		bus.on('busy', () => {})
	}

	assert.throws(() => bus.on('busy', () => {}), isBusLimit)
	// A repeat subscription of a registered handler is a
	// refcount increment, not a new registration.
	bus.on('other', shared)
	bus.on('other', shared)
	assert.equal(bus.listenerCount('other'), 1)
	bus.dispose()
})

test('HB-795 add. 64: onNode refuses a tag past its cap', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	try {
		let registered = 0
		assert.throws(() => {
			for (let i = 0; i < 300; i++) {
				client.session.onNode(`tag-${i}`, () => {})
				registered += 1
			}
		}, isNodeLimit)
		assert.ok(registered < 300, 'the cap refused before 300 host tags (internal tags count too)')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-795 add. 64: onNode refuses a handler past the per-tag cap, repeats stay legal', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	try {
		const shared = () => {}
		for (let i = 0; i < 256; i++) {
			client.session.onNode('busy-tag', () => {})
		}

		assert.throws(() => client.session.onNode('busy-tag', () => {}), isNodeLimit)
		client.session.onNode('repeat-tag', shared)
		client.session.onNode('repeat-tag', shared)
	} finally {
		await client.end().catch(() => {})
	}
})
