// fix2267 (HB-872 addendum 7): a lawful storage port beside
// an error field, or a fetchLatest function beside
// acknowledged:false, still resolved a version (fix2171
// judged only the array/response answers). They now refuse
// construction with session/bad-version-options, like the
// error-only storage.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createConnectVersionResolver } from '../dist/esm/client/wa-version.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const isBadOptions = (err) => err instanceof KernelError && err.code === 'session/bad-version-options'
const storage = () => ({ read: async () => undefined, write: async () => {} })
const fetchLatest = () => async () => [2, 3000, 1056665999]

test('fix2267 control: lawful storage and fetchLatest resolve', async () => {
	const resolver = createConnectVersionResolver({ storage: storage(), fetchLatest: fetchLatest() })
	assert.deepEqual(await resolver.resolve(), [2, 3000, 1056665999])
})

for (const [label, options] of [
	['storage error', () => ({ storage: { ...storage(), error: 'refused' }, fetchLatest: fetchLatest() })],
	['fetchLatest acknowledged-false', () => ({
		storage: storage(),
		fetchLatest: Object.assign(fetchLatest(), { acknowledged: false })
	})],
	['error-only storage contrast', () => ({ storage: { error: 'refused' }, fetchLatest: fetchLatest() })]
]) {
	test(`fix2267: ${label} refuses construction`, () => {
		assert.throws(() => createConnectVersionResolver(options()), isBadOptions)
	})
}
