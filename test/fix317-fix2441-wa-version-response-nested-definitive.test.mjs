// fix2441 (HB-872 addendum 11): a lawful fetch answer
// carrying definitive failure fields at a nested layer —
// body, getReader, reader, read, chunk, chunk value or
// text — was still read and its version adopted. It now
// reads as unreadable and the bundled floor stands. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BUNDLED_WA_VERSION, fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'

const BODY = 'x"client_revision":1059000001,y'
const FLOOR = { version: [...BUNDLED_WA_VERSION], isLatest: false }
const LATEST = { version: [2, 3000, 1059000001], isLatest: true }
const withFields = (value, fields) => Object.assign(value, fields)

const readerResponse = (mutate = () => {}) => {
	const bytes = new TextEncoder().encode(BODY)
	let sent = false
	const reader = {
		read: async () => {
			if (sent) {
				return { done: true }
			}

			sent = true
			return { done: false, value: bytes }
		},
		cancel: async () => {},
		releaseLock: () => {}
	}
	const body = { getReader: () => reader, cancel: async () => {} }
	const response = { ok: true, status: 200, body, text: async () => BODY }
	mutate({ response, body, reader, bytes })
	return response
}

const fetchWith = (response) => fetchLatestWaWebVersion({ fetchImpl: async () => response })

test('fix2441 control: lawful reader and text answers adopt the version', async () => {
	assert.deepEqual(await fetchWith(readerResponse()), LATEST)
	assert.deepEqual(await fetchWith({ ok: true, status: 200, text: async () => BODY }), LATEST)
})

for (const [label, mutate] of [
	['body with an error field', ({ body }) => { body.error = 'read failed' }],
	['body with acknowledged false', ({ body }) => { body.acknowledged = false }],
	['getReader slot with an error field', ({ body }) => { body.getReader = withFields(body.getReader, { error: 'read failed' }) }],
	['reader with an error field', ({ reader }) => { reader.error = 'read failed' }],
	['read slot with an error field', ({ reader }) => { reader.read = withFields(reader.read, { error: 'read failed' }) }],
	['chunk value with an error field', ({ bytes }) => { bytes.error = 'read failed' }]
]) {
	test(`fix2441: ${label} falls back to the floor`, async () => {
		assert.deepEqual(await fetchWith(readerResponse(mutate)), FLOOR)
	})
}

test('fix2441: chunk with an error field falls back to the floor', async () => {
	const response = readerResponse(({ reader }) => {
		const read = reader.read
		reader.read = async () => ({ ...(await read()), error: 'read failed' })
	})
	assert.deepEqual(await fetchWith(response), FLOOR)
})

test('fix2441: text slot with an error field falls back to the floor', async () => {
	const response = { ok: true, status: 200, text: withFields(async () => BODY, { error: 'read failed' }) }
	assert.deepEqual(await fetchWith(response), FLOOR)
})

test('fix2441 contrast: error-only response falls back to the floor', async () => {
	const response = { ok: true, status: 200, error: 'read failed', text: async () => BODY }
	assert.deepEqual(await fetchWith(response), FLOOR)
})
