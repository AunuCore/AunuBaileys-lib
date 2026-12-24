// fix2056 (HB-982 addendum 234): a megabyte string as a numeric
// option value echoed whole in the error context on the media
// and recent-store surfaces. The echo is capped at 512; numeric
// values still echo as themselves. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MediaService } from '../dist/esm/services/media.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const HUGE = 'x'.repeat(1_000_000)
const PORT = { query: async () => ({ tag: 'iq', attrs: {} }) }

const caughtOf = (run) => {
	try {
		run()
	} catch (err) {
		return err
	}

	return undefined
}

test('fix2056: media numeric options echo capped', () => {
	for (const key of ['maxDownloadBytes', 'maxUploadBytes', 'timeoutMs']) {
		const err = caughtOf(() => new MediaService(PORT, undefined, { [key]: HUGE }))
		assert.equal(err?.code, 'service/invalid-request', key)
		assert.equal(typeof err.context[key], 'string', key)
		assert.ok(err.context[key].length <= 512, `${key} echo ${err.context[key].length}`)
	}
})

test('fix2056: recent-store numeric options echo capped', () => {
	for (const key of ['capacity', 'ttlMs', 'maxBytes']) {
		const err = caughtOf(() => new RecentMessageStore({ [key]: HUGE }))
		assert.equal(err?.code, 'runtime/recent-store-invalid-options', key)
		assert.equal(typeof err.context[key], 'string', key)
		assert.ok(err.context[key].length <= 512, `${key} echo ${err.context[key].length}`)
	}
})

test('fix2056 control: a numeric value still echoes as itself', () => {
	assert.equal(caughtOf(() => new MediaService(PORT, undefined, { maxDownloadBytes: -1 })).context.maxDownloadBytes, -1)
	assert.equal(caughtOf(() => new RecentMessageStore({ capacity: -1 })).context.capacity, -1)
})
