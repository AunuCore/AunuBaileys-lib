// fix1246 (HB-1043 add. 42): a construction failing on onEvict after
// the instance count rose leaked the count, so dispose never released
// the drain latch and queued saves parked past teardown.
import assert from 'node:assert/strict'
import test from 'node:test'
import { makeAuthStateFromStore } from '../dist/esm/store/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const raceMs = async (promise, ms) => {
	let settled = false
	let outcome = 'pending'
	promise.then(
		() => { settled = true; outcome = 'resolved' },
		(err) => { settled = true; outcome = `rejected:${err?.code ?? String(err)}` }
	)
	await sleep(ms)
	return { settled, outcome }
}
const hangingStore = () => ({
	get: async () => undefined,
	set: () => new Promise(() => {}),
	delete: async () => {},
	list: async () => []
})

const runEpoch = async (poisoned) => {
	const keepalive = setInterval(() => {}, 1000)
	try {
		const store = hangingStore()
		if (poisoned) {
			assert.throws(() => makeAuthStateFromStore(store, { onEvict: 'x' }), (err) => err?.code === 'config/invalid-eviction-hook')
		}
		const auth = makeAuthStateFromStore(store, { backendTimeoutMs: 50 })
		const first = auth.signalStore.saveRegistrationId(1)
		await raceMs(first, 300)
		const second = auth.signalStore.saveRegistrationId(2)
		auth.dispose()
		return await raceMs(second, 800)
	} finally {
		clearInterval(keepalive)
	}
}

test('fix1246: failed construction does not leak the instance count', async () => {
	const result = await runEpoch(true)
	assert.equal(result.settled, true, `queued save settles after dispose (got ${result.outcome})`)
	assert.equal(result.outcome, 'rejected:auth-state/closed')
})

test('fix1246 control: clean epoch releases the drain on dispose', async () => {
	const result = await runEpoch(false)
	assert.equal(result.settled, true)
	assert.equal(result.outcome, 'rejected:auth-state/closed')
})
