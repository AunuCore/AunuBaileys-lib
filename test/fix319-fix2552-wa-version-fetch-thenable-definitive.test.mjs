// fix2552 (HB-872 addendum 16): a lawful fetch response
// inside a definitive thenable was still adopted and its
// version reported as latest. The fetch answer thenable is
// judged at every adoption level before it is adopted:
// the body is discarded unread and the bundled floor
// stands with isLatest false, like the error-only
// response. Empty definitive spellings stay lawful. Fully
// offline.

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

const DEFINITIVE = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]
const EMPTY = [{ acknowledged: true }, { error: 0 }, { error: '' }, { errors: [] }]

const thenable = (value, fields = {}) => ({
	...fields,
	then(onFulfilled) {
		onFulfilled(value)
	}
})

const responseFor = (body, counter) => ({
	ok: true,
	status: 200,
	text: async () => {
		counter.textReads += 1
		return body
	}
})

test('fix2552 control: a lawful nested thenable fetch answer is read and reported latest', async () => {
	const counter = { textReads: 0 }
	const latest = await fetchLatestBaileysVersion({
		fetchImpl: () => thenable(thenable(responseFor(PIN_BODY, counter)))
	})
	assert.equal(latest.isLatest, true)
	assert.deepEqual(latest.version, FRESH)
	assert.equal(counter.textReads, 1)
})

for (const [field, value] of DEFINITIVE) {
	test(`fix2552: a pin fetch definitive thenable (${field}) falls back unread`, async () => {
		const counter = { textReads: 0 }
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: () => thenable(thenable(responseFor(PIN_BODY, counter), { [field]: value }))
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
		assert.equal(counter.textReads, 0)
	})

	test(`fix2552: a sw.js fetch definitive thenable (${field}) falls back unread`, async () => {
		const counter = { textReads: 0 }
		const latest = await fetchLatestWaWebVersion({
			fetchImpl: () => thenable(thenable(responseFor(SW_BODY, counter), { [field]: value }))
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
		assert.equal(counter.textReads, 0)
	})
}

for (const fields of EMPTY) {
	test(`fix2552 control: empty definitive spelling ${JSON.stringify(fields)} on the fetch thenable stays lawful`, async () => {
		const counter = { textReads: 0 }
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: () => thenable(thenable(responseFor(PIN_BODY, counter), fields))
		})
		assert.equal(latest.isLatest, true)
		assert.deepEqual(latest.version, FRESH)
	})
}

test('fix2552 contrast: a direct definitive thenable fetch answer falls back unread', async () => {
	const counter = { textReads: 0 }
	const latest = await fetchLatestBaileysVersion({
		fetchImpl: () => thenable(responseFor(PIN_BODY, counter), { error: 'read failed' })
	})
	assert.equal(latest.isLatest, false)
	assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	assert.equal(counter.textReads, 0)
})

test('fix2552 contrast: an error-only response falls back unread', async () => {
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
