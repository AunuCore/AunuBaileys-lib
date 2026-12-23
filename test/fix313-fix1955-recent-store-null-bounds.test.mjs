// fix1955 (HB-975 addendum 95): RecentMessageStore read a
// null capacity/ttlMs/maxBytes as absent and silently took
// the full default bound. Only undefined defaults now; a
// present null enters the same validation as any other
// value and refuses recent-store-invalid-options. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

for (const options of [{ capacity: null }, { ttlMs: null }, { maxBytes: null }]) {
	test(`fix1955: ${Object.keys(options)[0]}: null refuses recent-store-invalid-options`, () => {
		assert.throws(
			() => new RecentMessageStore(options),
			(err) => err.code === 'runtime/recent-store-invalid-options'
		)
	})
}

test('fix1955 control: absent and valid bounds still construct', () => {
	assert.ok(new RecentMessageStore())
	assert.ok(new RecentMessageStore({ capacity: 10, ttlMs: 60000, maxBytes: 1024 }))
	assert.throws(
		() => new RecentMessageStore({ capacity: false }),
		(err) => err.code === 'runtime/recent-store-invalid-options'
	)
})
