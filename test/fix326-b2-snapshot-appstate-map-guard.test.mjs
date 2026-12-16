// Fix 3.0.26 regression tests — HB-1004 addendum 319 (item
// 171): copyAppStateSyncKeys walked the seed array with a raw
// `.map`, so an index getter or a shadowed `map` that threw
// escaped createClient as a raw TypeError with no code. The
// copy now walks indices through hostRead (the structured
// config refusal) and never consults `map`. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { makeClient, makeRig, registeredRaw } from './helpers/fix326-b2-rig.mjs'

const keyRecord = () => ({ keyId: 'a2V5LTE=', keyData: 'a2V5LWRhdGE=' })

test('HB-1004 add. 319: a throwing index getter refuses structured, never raw', async () => {
	const rig = makeRig()
	const keys = [keyRecord()]
	Object.defineProperty(keys, '0', {
		get() {
			throw new TypeError('index boom')
		}
	})
	assert.throws(
		() => makeClient(rig, { initialCreds: registeredRaw({ appStateSyncKeys: keys }) }),
		(err) => err instanceof KernelError && err.code === 'config/bad-client-options'
	)
})

test('HB-1004 add. 319: a shadowed throwing map is never consulted', async () => {
	const rig = makeRig()
	const keys = [keyRecord()]
	Object.defineProperty(keys, 'map', {
		value() {
			throw new TypeError('map boom')
		}
	})
	const { client } = makeClient(rig, { initialCreds: registeredRaw({ appStateSyncKeys: keys }) })
	await client.end().catch(() => {})
})

test('HB-1004 add. 319: a throwing length getter refuses structured', async () => {
	const rig = makeRig()
	const keys = new Proxy([keyRecord()], {
		get(target, property, receiver) {
			if (property === 'length') {
				throw new TypeError('length boom')
			}

			return Reflect.get(target, property, receiver)
		}
	})
	assert.throws(
		() => makeClient(rig, { initialCreds: registeredRaw({ appStateSyncKeys: keys }) }),
		(err) => err instanceof KernelError && err.code === 'config/bad-client-options'
	)
})

test('HB-1004 add. 319: an ordinary key list still constructs', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw({ appStateSyncKeys: [keyRecord()] }) })
	await client.end().catch(() => {})
})
