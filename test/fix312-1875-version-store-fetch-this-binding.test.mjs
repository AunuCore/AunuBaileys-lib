// fix1875 (HB-775 addendum 26): VersionStore stored
// fetchLatest bare, so a method fetch port keeping audit
// state on `this` wrote onto the store instance instead of
// the host's options (storage read/write already bound to
// their owner). fetchLatest binds to options; the
// single-flight key keeps the original port identity.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createVersionStore } from '../dist/esm/services/version-store.js'

test('fix1875: a method fetchLatest runs against the options object', async () => {
	let stored
	const storage = {
		read: async () => stored,
		write: async (text) => {
			stored = text
		}
	}
	const options = {
		storage,
		async fetchLatest() {
			this.fetches = (this.fetches ?? 0) + 1
			return [2, 3000, 1]
		}
	}
	const store = createVersionStore(options)
	assert.deepEqual(await store.resolve(), [2, 3000, 1])
	assert.equal(options.fetches, 1, 'fetch state lands on options')
	assert.ok(stored !== undefined, 'the version still persists')
})

test('fix1875 control: siblings sharing one fetch port still single-flight', async () => {
	let stored
	let fetches = 0
	const storage = {
		read: async () => stored,
		write: async (text) => {
			stored = text
		}
	}
	const fetchLatest = async () => {
		fetches += 1
		await new Promise((resolve) => setTimeout(resolve, 20))
		return [2, 3000, 2]
	}
	const first = createVersionStore({ storage, fetchLatest })
	const second = createVersionStore({ storage, fetchLatest })
	const [a, b] = await Promise.all([first.resolve(), second.resolve()])
	assert.deepEqual(a, [2, 3000, 2])
	assert.deepEqual(b, [2, 3000, 2])
	assert.equal(fetches, 1, 'one shared flight across sibling instances')
})
