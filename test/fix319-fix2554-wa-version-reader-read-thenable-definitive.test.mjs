// fix2554 (HB-872 addendum 18): a lawful chunk inside a
// definitive thenable from reader.read() was still
// accepted as the body and its version reported as
// latest. The read answer thenable is judged at every
// adoption level before it is adopted: the body counts
// as unreadable and the bundled floor stands with
// isLatest false, like the error-only read answer. Empty
// definitive spellings stay lawful. Fully offline.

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

// A stream response whose first read answer is built by
// wrapRead around the lawful chunk; later reads report
// done. Cancels are counted.
const fetchWithReader = (body, wrapRead, counter) => async () => {
	let sent = false
	const reader = {
		read: () => {
			if (sent) {
				return Promise.resolve({ done: true, value: undefined })
			}
			sent = true
			return wrapRead({ done: false, value: new TextEncoder().encode(body) })
		},
		cancel: async () => {
			counter.cancels += 1
		},
		releaseLock: () => {}
	}
	return {
		ok: true,
		status: 200,
		text: async () => '',
		body: { getReader: () => reader }
	}
}

test('fix2554 control: a lawful nested thenable read answer is read and reported latest', async () => {
	const counter = { cancels: 0 }
	const latest = await fetchLatestBaileysVersion({
		fetchImpl: fetchWithReader(PIN_BODY, (chunk) => thenable(thenable(chunk)), counter)
	})
	assert.equal(latest.isLatest, true)
	assert.deepEqual(latest.version, FRESH)
})

for (const [field, value] of DEFINITIVE) {
	test(`fix2554: a pin reader definitive thenable (${field}) falls back to the floor`, async () => {
		const counter = { cancels: 0 }
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: fetchWithReader(PIN_BODY, (chunk) => thenable(thenable(chunk, { [field]: value })), counter)
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	})

	test(`fix2554: a direct pin reader definitive thenable (${field}) falls back to the floor`, async () => {
		const counter = { cancels: 0 }
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: fetchWithReader(PIN_BODY, (chunk) => thenable(chunk, { [field]: value }), counter)
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	})

	test(`fix2554: a sw.js reader definitive thenable (${field}) falls back to the floor`, async () => {
		const counter = { cancels: 0 }
		const latest = await fetchLatestWaWebVersion({
			fetchImpl: fetchWithReader(SW_BODY, (chunk) => thenable(thenable(chunk, { [field]: value })), counter)
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	})
}

for (const fields of EMPTY) {
	test(`fix2554 control: empty definitive spelling ${JSON.stringify(fields)} on the read thenable stays lawful`, async () => {
		const counter = { cancels: 0 }
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: fetchWithReader(PIN_BODY, (chunk) => thenable(thenable(chunk, fields)), counter)
		})
		assert.equal(latest.isLatest, true)
		assert.deepEqual(latest.version, FRESH)
	})
}

test('fix2554 contrast: an error-only read answer falls back to the floor', async () => {
	const counter = { cancels: 0 }
	const latest = await fetchLatestBaileysVersion({
		fetchImpl: fetchWithReader(PIN_BODY, () => Promise.resolve({ error: 'read failed' }), counter)
	})
	assert.equal(latest.isLatest, false)
	assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
})
