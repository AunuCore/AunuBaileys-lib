// Fix 3.0.26 regression tests — HB-729 addendum 45 (item
// 143): a non-boolean fireInitQueries ('false' from an
// env/JSON config, 0) coerced silently to true through the
// `!== false` read, firing the init queries the host meant to
// switch off. The boolean verdict is now explicit, like
// reconnect.enabled. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { makeClient, makeRig } from './helpers/fix326-b2-rig.mjs'

const isBadClientOptions = (err) => err instanceof KernelError && err.code === 'config/bad-client-options'

test("HB-729 add. 45: fireInitQueries 'false' (string) refuses at construction", () => {
	const rig = makeRig()
	assert.throws(() => makeClient(rig, { fireInitQueries: 'false' }), isBadClientOptions)
})

test('HB-729 add. 45: fireInitQueries 0 refuses at construction', () => {
	const rig = makeRig()
	assert.throws(() => makeClient(rig, { fireInitQueries: 0 }), isBadClientOptions)
})

test('HB-729 add. 45: boolean fireInitQueries values construct', async () => {
	const rig = makeRig()
	const off = makeClient(rig, { fireInitQueries: false })
	await off.client.end().catch(() => {})
	const on = makeClient(rig, { fireInitQueries: true })
	await on.client.end().catch(() => {})
})
