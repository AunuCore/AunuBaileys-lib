// Fix 3.0.26 regression tests — HB-729 addendum 39 (item
// 104): onNode options were read without a record/closed-key
// verdict — a typo'd `settleBoundMS` dropped in silence (the
// declared ack bound never armed) and a string options value
// registered cleanly. Options must now be a record carrying
// only settleBoundMs. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeClient, makeRig } from './helpers/fix326-b2-rig.mjs'

const isBadNodeHandler = (err) => err !== null && typeof err === 'object' && err.code === 'session/bad-node-handler'

test('HB-729 add. 39: a typo’d settleBoundMS key refuses', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	try {
		assert.throws(() => client.session.onNode('message', () => {}, { settleBoundMS: 100 }), isBadNodeHandler)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-729 add. 39: non-record options refuse', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	try {
		assert.throws(() => client.session.onNode('message', () => {}, 'fast'), isBadNodeHandler)
		assert.throws(() => client.session.onNode('message', () => {}, null), isBadNodeHandler)
		assert.throws(() => client.session.onNode('message', () => {}, []), isBadNodeHandler)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-729 add. 39: the declared bound and empty options still register', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	try {
		const offBound = client.session.onNode('message', () => {}, { settleBoundMs: 100 })
		offBound()
		const offEmpty = client.session.onNode('message', () => {}, {})
		offEmpty()
		const offAbsent = client.session.onNode('message', () => {})
		offAbsent()
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-729 add. 39: a bad settleBoundMs value still refuses', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig)
	try {
		assert.throws(() => client.session.onNode('message', () => {}, { settleBoundMs: -1 }), isBadNodeHandler)
	} finally {
		await client.end().catch(() => {})
	}
})
