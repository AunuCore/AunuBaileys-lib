// fix2171 (HB-872 addendum 5): a plausible version array
// carrying a definitive refusal record (acknowledged:false
// or a non-empty error) from the host fetch port was
// adopted and persisted into the monotonic memory, and an
// ok fetch response carrying one had its body read and
// reported isLatest. Both now count as a failed fetch and
// degrade to the bundled floor. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	BUNDLED_WA_VERSION,
	createConnectVersionResolver,
	fetchLatestBaileysVersion,
	fetchLatestWaWebVersion
} from '../dist/esm/client/wa-version.js'

const FRESH = [2, 3000, BUNDLED_WA_VERSION[2] + 1]
const SW_BODY = `self.__x = {"client_revision":${FRESH[2]}}`
const PIN_BODY = `const version = [${FRESH.join(', ')}]`

const runResolver = async (fetched) => {
	let stored
	const resolver = createConnectVersionResolver({
		fetchLatest: async () => fetched,
		storage: {
			read: async () => stored,
			write: async (text) => {
				stored = text
			}
		}
	})
	const resolved = await resolver.resolve()
	return { resolved, stored }
}

test('fix2171 control: a lawful fetched version resolves and persists', async () => {
	const { resolved, stored } = await runResolver([...FRESH])
	assert.deepEqual(resolved, FRESH)
	assert.ok(stored?.includes(String(FRESH[2])), 'the fresh version persisted')
})

for (const [label, fetched] of [
	['array+error', Object.assign([...FRESH], { error: 'fetch refused' })],
	['array+acknowledged-false', Object.assign([...FRESH], { acknowledged: false })],
	['error-only contrast', { error: 'fetch refused' }]
]) {
	test(`fix2171: ${label} degrades to the bundled floor, nothing fresh persists`, async () => {
		const { resolved, stored } = await runResolver(fetched)
		assert.deepEqual(resolved, [...BUNDLED_WA_VERSION])
		assert.ok(!stored?.includes(String(FRESH[2])), 'the refused version never persisted')
	})
}

const fetchImplFor = (body, extra, counter) => async () => ({
	ok: true,
	status: 200,
	text: async () => {
		counter.textReads += 1
		return body
	},
	...extra
})

test('fix2171 control: a lawful ok response is read and reported latest', async () => {
	const counter = { textReads: 0 }
	const latest = await fetchLatestWaWebVersion({ fetchImpl: fetchImplFor(SW_BODY, { acknowledged: true, error: '' }, counter) })
	assert.equal(latest.isLatest, true)
	assert.deepEqual(latest.version, FRESH)
	assert.equal(counter.textReads, 1)
})

for (const [label, extra] of [
	['ok+error', { error: 'fetch refused' }],
	['ok+acknowledged-false', { acknowledged: false }]
]) {
	test(`fix2171: an ${label} sw.js response falls back unread`, async () => {
		const counter = { textReads: 0 }
		const latest = await fetchLatestWaWebVersion({ fetchImpl: fetchImplFor(SW_BODY, extra, counter) })
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
		assert.equal(counter.textReads, 0, 'the refused body was never read')
	})

	test(`fix2171: an ${label} pin response falls back unread`, async () => {
		const counter = { textReads: 0 }
		const latest = await fetchLatestBaileysVersion({ fetchImpl: fetchImplFor(PIN_BODY, extra, counter) })
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
		assert.equal(counter.textReads, 0, 'the refused body was never read')
	})
}

test('fix2171 contrast: a not-ok response still falls back', async () => {
	const counter = { textReads: 0 }
	const latest = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({
			ok: false,
			status: 500,
			text: async () => {
				counter.textReads += 1
				return SW_BODY
			}
		})
	})
	assert.equal(latest.isLatest, false)
	assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
})
