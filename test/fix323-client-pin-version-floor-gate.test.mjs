// fix323-client-pin-version-floor-gate.test.mjs — HB-1012 addendum 7.
//
// The pin path of the version fetcher labelled any positive pin as
// latest, with no bundled-floor gate (the sw.js path has carried
// isLatestCandidate since addendum 2). A stale pin [2,3000,1] was
// returned as the latest below the floor, won the combined
// fetcher whenever sw.js was unreachable, and a connect resolver
// over empty custom storage inherited and persisted it. The pin
// now takes the same floor gate: below the floor it is a stale
// read and the bundled fallback answers instead.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	BUNDLED_WA_VERSION,
	createConnectVersionResolver,
	fetchLatestBaileysVersion,
	fetchLatestWaVersion
} from '../dist/esm/client/wa-version.js'

const floor = { version: [...BUNDLED_WA_VERSION], isLatest: false }
const resp = (body) => async () => ({ ok: true, status: 200, text: async () => body })
const pin = (revision) => resp(`const version = [2, 3000, ${revision}]`)
const FLOOR_REVISION = BUNDLED_WA_VERSION[2]

test('HB-1012 add. 7: a pin below the bundled floor is a stale read, never the latest', async () => {
	assert.deepEqual(await fetchLatestBaileysVersion({ fetchImpl: pin(1) }), floor)
	assert.deepEqual(await fetchLatestBaileysVersion({ fetchImpl: pin(FLOOR_REVISION - 1) }), floor)
})

test('HB-1012 add. 7 control: a pin at or above the floor still reads as the latest', async () => {
	assert.deepEqual(await fetchLatestBaileysVersion({ fetchImpl: pin(FLOOR_REVISION) }), {
		version: [2, 3000, FLOOR_REVISION],
		isLatest: true
	})
	assert.deepEqual(await fetchLatestBaileysVersion({ fetchImpl: pin(FLOOR_REVISION + 2) }), {
		version: [2, 3000, FLOOR_REVISION + 2],
		isLatest: true
	})
})

test('HB-1012 add. 7: with sw.js unreachable the combined fetcher never returns the stale pin', async () => {
	const fetchImpl = async (url) => {
		if (url.includes('sw.js')) {
			throw new Error('sw unreachable')
		}

		return { ok: true, status: 200, text: async () => 'const version = [2, 3000, 1]' }
	}
	assert.deepEqual(await fetchLatestWaVersion({ fetchImpl }), floor)
})

test('HB-1012 add. 7 control: a fresh sw.js revision still beats the stale pin', async () => {
	const fresh = FLOOR_REVISION + 87
	const fetchImpl = async (url) =>
		url.includes('sw.js')
			? { ok: true, status: 200, text: async () => `{"client_revision":${fresh}}` }
			: { ok: true, status: 200, text: async () => 'const version = [2, 3000, 1]' }
	assert.deepEqual(await fetchLatestWaVersion({ fetchImpl }), { version: [2, 3000, fresh], isLatest: true })
})

test('HB-1012 add. 7: a resolver over empty custom storage resolves at the floor, not the stale pin', async () => {
	let stored
	const storage = {
		read: async () => stored,
		write: async (text) => {
			stored = text
		}
	}
	const fetchImpl = async (url) => {
		if (url.includes('sw.js')) {
			throw new Error('sw unreachable')
		}

		return { ok: true, status: 200, text: async () => 'const version = [2, 3000, 1]' }
	}
	const resolver = createConnectVersionResolver({
		storage,
		fetchLatest: async () => (await fetchLatestWaVersion({ fetchImpl })).version
	})
	assert.deepEqual(await resolver.resolve(), [...BUNDLED_WA_VERSION])
	assert.notEqual(stored, JSON.stringify({ version: [2, 3000, 1] }), 'the stale pin was never persisted')
})
