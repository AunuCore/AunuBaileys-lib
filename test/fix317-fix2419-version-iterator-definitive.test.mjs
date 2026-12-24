// fix2419 (HB-872 addendum 10): a lawful version array
// whose iterator method, iterator, next function or step
// carried a definitive field was accepted by compare and
// newer, and a fetched answer was persisted. The
// sanitize walk now refuses runtime/version-invalid.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { compareVersions, createVersionStore, newerVersion } from '../dist/esm/services/version-store.js'

const withCarrier = (items, carrier, field = 'error', value = 'version unavailable') => {
	const answer = [...items]
	const method = () => {
		let index = 0
		const next = () => {
			if (index >= items.length) {
				return { done: true, value: undefined }
			}

			const step = { done: false, value: items[index] }
			index += 1
			if (carrier === 'step' && index === 1) {
				step[field] = value
			}

			return step
		}
		if (carrier === 'next') {
			next[field] = value
		}

		const iterator = { next }
		if (carrier === 'iterator') {
			iterator[field] = value
		}

		return iterator
	}
	if (carrier === 'method') {
		method[field] = value
	}

	answer[Symbol.iterator] = method
	return answer
}

const versionInvalid = (err) => err && err.code === 'runtime/version-invalid'

for (const carrier of ['method', 'iterator', 'next', 'step']) {
	test(`fix2419: compareVersions with a definitive ${carrier} refuses version-invalid`, () => {
		assert.throws(() => compareVersions(withCarrier([2, 3000, 999], carrier), [2, 3000, 1]), versionInvalid)
		assert.throws(() => newerVersion([2, 3000, 1], withCarrier([2, 3000, 999], carrier)), versionInvalid)
	})
}

test('fix2419: errors and acknowledged spellings on the carriers refuse version-invalid', () => {
	assert.throws(() => compareVersions(withCarrier([2, 3000, 999], 'iterator', 'errors', [{ message: 'failed' }]), [2, 3000, 1]), versionInvalid)
	assert.throws(() => compareVersions(withCarrier([2, 3000, 999], 'step', 'acknowledged', false), [2, 3000, 1]), versionInvalid)
})

test('fix2419: a fetched version with a definitive step is refused and not persisted', async () => {
	let written
	const store = createVersionStore({
		storage: {
			read: async () => undefined,
			write: async (text) => {
				written = text
			}
		},
		fetchLatest: async () => withCarrier([2, 3000, 999], 'step')
	})
	await assert.rejects(store.resolve(), versionInvalid)
	assert.equal(written, undefined)
})

test('fix2419 control: plain version arrays still compare, pick newer and persist', async () => {
	assert.equal(compareVersions([2, 3000, 999], [2, 3000, 1]), 998)
	assert.deepEqual(newerVersion([2, 3000, 1], [2, 3000, 999]), [2, 3000, 999])
	let written
	const store = createVersionStore({
		storage: {
			read: async () => undefined,
			write: async (text) => {
				written = text
			}
		},
		fetchLatest: async () => [2, 3000, 999]
	})
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
	assert.equal(JSON.parse(written).version.join('.'), '2.3000.999')
})

test('fix2419 control: an empty definitive spelling on the iterator stays lawful', () => {
	assert.equal(compareVersions(withCarrier([2, 3000, 999], 'iterator', 'error', 0), [2, 3000, 1]), 998)
})

test('fix2419 contrast: an error-only version keeps version-invalid', () => {
	assert.throws(() => compareVersions({ error: 'version unavailable' }, [2, 3000, 1]), versionInvalid)
})
