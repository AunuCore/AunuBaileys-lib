// fix2484 (HB-872 addendum 14): a lawful fetch Promise
// carrying a definitive refusal field was still awaited by
// fetchLatestBaileysVersion and its version adopted as
// latest. The Promise itself now takes the definitive
// judgement in both fetchers: the body is discarded unread
// and the bundled floor stands with isLatest false, like
// the error-only response. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	BUNDLED_WA_VERSION,
	fetchLatestBaileysVersion,
	fetchLatestWaWebVersion
} from '../dist/esm/client/wa-version.js'

const FRESH = [2, 3000, BUNDLED_WA_VERSION[2] + 1]
const SW_BODY = `self.__x = {"client_revision":${FRESH[2]}}`
const PIN_BODY = `const version = [${FRESH.join(', ')}]`

const FIELDS = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]

const fetchImplFor = (body, counter, promiseFields) => () => {
	const promise = Promise.resolve({
		ok: true,
		status: 200,
		text: async () => {
			counter.textReads += 1
			return body
		}
	})
	return promiseFields ? Object.assign(promise, promiseFields) : promise
}

test('fix2484 control: a plain fetch promise is read and reported latest', async () => {
	const counter = { textReads: 0 }
	const latest = await fetchLatestBaileysVersion({ fetchImpl: fetchImplFor(PIN_BODY, counter) })
	assert.equal(latest.isLatest, true)
	assert.deepEqual(latest.version, FRESH)
	assert.equal(counter.textReads, 1)
})

for (const [field, value] of FIELDS) {
	test(`fix2484: a pin fetch promise with definitive ${field} falls back unread`, async () => {
		const counter = { textReads: 0 }
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: fetchImplFor(PIN_BODY, counter, { [field]: value })
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
		assert.equal(counter.textReads, 0)
	})

	test(`fix2484: a sw.js fetch promise with definitive ${field} falls back unread`, async () => {
		const counter = { textReads: 0 }
		const latest = await fetchLatestWaWebVersion({
			fetchImpl: fetchImplFor(SW_BODY, counter, { [field]: value })
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
		assert.equal(counter.textReads, 0)
	})
}

test('fix2484 contrast: an error-only response falls back unread', async () => {
	const counter = { textReads: 0 }
	const latest = await fetchLatestBaileysVersion({
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			error: 'read failed',
			text: async () => {
				counter.textReads += 1
				return PIN_BODY
			}
		})
	})
	assert.equal(latest.isLatest, false)
	assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	assert.equal(counter.textReads, 0)
})
