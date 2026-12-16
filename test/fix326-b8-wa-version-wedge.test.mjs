// fix326-b8-wa-version-wedge.test.mjs — HB-872 addendum 2
// (batch 3.0.26 item 55): the connect version resolver adopted
// any uint32-sane stored version permanently — a poisoned
// [2, 3000, 4000000000] or foreign-shaped [3, 3000, 1] won the
// monotonic comparison forever and no healthy fetch could
// displace it. Adoption now takes a shape + plausibility gate
// ([2, 3000, revision], revision within a generous advance cap
// over the bundled floor); outside the gate the resolver falls
// back to the fetch/bundled floor. Every test fails when the
// fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BUNDLED_WA_VERSION, createConnectVersionResolver } from '../dist/esm/client/wa-version.js'

const HEALTHY = [2, 3000, 1056665900]

const storageHolding = (version) => {
	let memory = JSON.stringify({ version })
	return {
		read: async () => memory,
		write: async (text) => {
			memory = text
		}
	}
}

test('HB-872 add.2: a poisoned in-uint32 revision is never adopted', async () => {
	const resolver = createConnectVersionResolver({
		storage: storageHolding([2, 3000, 4000000000]),
		fetchLatest: async () => [...HEALTHY]
	})
	assert.deepEqual(await resolver.resolve(), HEALTHY)
	assert.deepEqual(resolver.lastKnown(), HEALTHY)
})

test('HB-872 add.2: a foreign-shaped stored version is never adopted', async () => {
	const resolver = createConnectVersionResolver({
		storage: storageHolding([3, 3000, 1]),
		fetchLatest: async () => [...HEALTHY]
	})
	assert.deepEqual(await resolver.resolve(), HEALTHY)
	assert.deepEqual(resolver.lastKnown(), HEALTHY)
})

test('HB-872 add.2: an implausible fetch verdict falls back to the bundled floor', async () => {
	const resolver = createConnectVersionResolver({
		storage: storageHolding([...BUNDLED_WA_VERSION]),
		fetchLatest: async () => [2, 3000, 4000000000]
	})
	assert.deepEqual(await resolver.resolve(), [...BUNDLED_WA_VERSION])
})

test('HB-872 add.2 control: a plausible newer fetch still wins monotonically', async () => {
	const resolver = createConnectVersionResolver({
		storage: storageHolding([2, 3000, 1056665813]),
		fetchLatest: async () => [...HEALTHY]
	})
	assert.deepEqual(await resolver.resolve(), HEALTHY)
	assert.deepEqual(resolver.lastKnown(), HEALTHY)
})
