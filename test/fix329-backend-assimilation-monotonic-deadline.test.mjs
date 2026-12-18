// fix329-backend-assimilation-monotonic-deadline.test.mjs —
// batch 3.0.29 item 64 (HB-1043 addendum 46, fix1331): the
// callBackend assimilation deadline ran on Date.now() — a
// forward wall-clock jump zeroed the remaining bound and
// failed a healthy assimilation, a backward jump
// stretched it past the funnel timeout (and past ~24.8
// days overflowed the timer to 1 ms). The deadline is
// monotonic and the remaining bound is clamped to the
// timer ceiling.
// Fully offline; Date.now is patched per case and always
// restored.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ObjectStorageKeyValueStore } from '../dist/esm/store/auth-state.js'

// A backend answer whose `then` getter flips: the first
// reads see a non-thenable (adoption resolves), later
// reads answer a thenable settling after settleMs. The
// wall-clock jump is applied at the flip.
const flippingClient = (settleMs, jumpAtFlip, jump) => ({
	getObject() {
		let reads = 0
		const value = {}
		Object.defineProperty(value, 'then', {
			get() {
				reads += 1
				if (reads <= 2) return undefined
				if (jumpAtFlip) jump(jumpAtFlip)
				return (resolve) => {
					setTimeout(() => resolve('stored-value'), settleMs)
				}
			}
		})
		return value
	},
	async putObject() {},
	async deleteObject() {},
	async listObjects() {
		return []
	}
})

const run = async (settleMs, jumpAtFlip, timeoutMs) => {
	const realNow = Date.now
	let offset = 0
	Date.now = () => realNow() + offset
	try {
		const store = new ObjectStorageKeyValueStore(
			flippingClient(settleMs, jumpAtFlip, (jumpMs) => {
				offset = jumpMs
			}),
			'auth:',
			timeoutMs
		)
		return await store.get('some-key').then(
			(v) => `ok:${v}`,
			(e) => e?.code ?? 'raw'
		)
	} finally {
		Date.now = realNow
	}
}

test('fix1331: a forward wall-clock jump at the flip does not fail a healthy assimilation', async () => {
	assert.equal(await run(30, 120_000, 60_000), 'ok:stored-value')
})

test('fix1331: a backward wall-clock jump does not stretch the assimilation bound', async () => {
	assert.equal(await run(200, -60_000, 100), 'auth-state/backend-failed')
})

test('fix1331: a far backward jump neither overflows the timer nor fails the assimilation', async () => {
	let overflowWarnings = 0
	const onWarning = (warning) => {
		if (warning.name === 'TimeoutOverflowWarning') overflowWarnings += 1
	}
	process.on('warning', onWarning)
	try {
		assert.equal(await run(30, -3_000_000_000, 60_000), 'ok:stored-value')
		assert.equal(overflowWarnings, 0)
	} finally {
		process.off('warning', onWarning)
	}
})

test('fix1331 control: no jump, a healthy assimilation lands and a slow one fails at the bound', async () => {
	assert.equal(await run(30, 0, 60_000), 'ok:stored-value')
	assert.equal(await run(200, 0, 100), 'auth-state/backend-failed')
})
