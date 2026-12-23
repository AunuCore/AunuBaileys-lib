// fix311-1829 — HB-775 addendum 20: RecentMessageStore
// now was snapshotted without binding, so a method clock
// reading its skew correction off `this` read the store
// instead of its options object. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

test('fix1829: method now runs with the options object as this', () => {
	let callsOnOptions = 0
	const options = {
		now() {
			if (this === options) {
				callsOnOptions += 1
			}

			return Date.now()
		}
	}
	const store = new RecentMessageStore(options)
	store.remember({
		id: 'm1',
		chatId: 'c1',
		from: '6281281@s.whatsapp.net',
		fromMe: false,
		timestamp: 1700000000,
		content: { conversation: 'halo' }
	})
	assert.ok(store.get('c1', 'm1'), 'message remembered')
	assert.ok(callsOnOptions >= 1, 'clock ran with the options object as this')
})
