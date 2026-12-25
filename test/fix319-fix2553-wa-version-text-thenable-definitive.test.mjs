// fix2553 (HB-872 addendum 17): a lawful body inside a
// definitive thenable from response.text() was still
// adopted and its version reported as latest. The text
// answer thenable is judged at every adoption level
// before it is adopted: the body counts as unreadable
// and the bundled floor stands with isLatest false, like
// the error-only text answer. Empty definitive spellings
// stay lawful. Fully offline.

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

const fetchWithText = (textAnswer) => async () => ({
	ok: true,
	status: 200,
	text: () => textAnswer
})

test('fix2553 control: a lawful nested thenable text answer is read and reported latest', async () => {
	const latest = await fetchLatestBaileysVersion({ fetchImpl: fetchWithText(thenable(thenable(PIN_BODY))) })
	assert.equal(latest.isLatest, true)
	assert.deepEqual(latest.version, FRESH)
})

for (const [field, value] of DEFINITIVE) {
	test(`fix2553: a pin text definitive thenable (${field}) falls back to the floor`, async () => {
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: fetchWithText(thenable(thenable(PIN_BODY, { [field]: value })))
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	})

	test(`fix2553: a direct pin text definitive thenable (${field}) falls back to the floor`, async () => {
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: fetchWithText(thenable(PIN_BODY, { [field]: value }))
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	})

	test(`fix2553: a sw.js text definitive thenable (${field}) falls back to the floor`, async () => {
		const latest = await fetchLatestWaWebVersion({
			fetchImpl: fetchWithText(thenable(thenable(SW_BODY, { [field]: value })))
		})
		assert.equal(latest.isLatest, false)
		assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
	})
}

for (const fields of EMPTY) {
	test(`fix2553 control: empty definitive spelling ${JSON.stringify(fields)} on the text thenable stays lawful`, async () => {
		const latest = await fetchLatestBaileysVersion({
			fetchImpl: fetchWithText(thenable(thenable(PIN_BODY, fields)))
		})
		assert.equal(latest.isLatest, true)
		assert.deepEqual(latest.version, FRESH)
	})
}

test('fix2553 contrast: an error-only text answer falls back to the floor', async () => {
	const latest = await fetchLatestBaileysVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => ({ error: 'read failed' }) })
	})
	assert.equal(latest.isLatest, false)
	assert.deepEqual(latest.version, [...BUNDLED_WA_VERSION])
})
