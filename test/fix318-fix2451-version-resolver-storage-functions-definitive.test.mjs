// fix2451 (HB-872 addendum 12): lawful storage read/write
// functions carrying a definitive refusal field were
// accepted by createConnectVersionResolver and resolved
// like the control (fix2267 judged only the storage
// record and the fetchLatest function). They now refuse
// construction with session/bad-version-options, like the
// error-only storage. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createConnectVersionResolver } from '../dist/esm/client/wa-version.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const FIELDS = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]

const isBadOptions = (err) => err instanceof KernelError && err.code === 'session/bad-version-options'
const fetchLatest = () => async () => [2, 3000, 1056665999]

test('fix2451 control: lawful storage functions resolve', async () => {
	const resolver = createConnectVersionResolver({
		storage: { read: async () => undefined, write: async () => {} },
		fetchLatest: fetchLatest()
	})
	assert.deepEqual(await resolver.resolve(), [2, 3000, 1056665999])
})

for (const [field, value] of FIELDS) {
	test(`fix2451: a storage read function with definitive ${field} refuses construction`, () => {
		assert.throws(
			() =>
				createConnectVersionResolver({
					storage: { read: Object.assign(async () => undefined, { [field]: value }), write: async () => {} },
					fetchLatest: fetchLatest()
				}),
			isBadOptions
		)
	})

	test(`fix2451: a storage write function with definitive ${field} refuses construction`, () => {
		assert.throws(
			() =>
				createConnectVersionResolver({
					storage: { read: async () => undefined, write: Object.assign(async () => {}, { [field]: value }) },
					fetchLatest: fetchLatest()
				}),
			isBadOptions
		)
	})
}

test('fix2451 contrast: error-only storage keeps bad-version-options', () => {
	assert.throws(
		() => createConnectVersionResolver({ storage: { error: 'read failed' }, fetchLatest: fetchLatest() }),
		isBadOptions
	)
})
