// fix2031 (HB-913 addendum 7): a non-array enumeration answer at
// the identity-bound-state gate read as absent, so a partial
// restore never triggered the witness sweep and corpse sessions
// stood without a seam. It now answers "present" like a throw.
// Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const seedSession = async (inner) => {
	inner.sessions.set('628222.0', JSON.stringify({ _sessions: { x: {} } }))
}

for (const answer of [0, '', 'ERR', true, Number.NaN, {}, false, null]) {
	test(`fix2031: a session enumeration of ${String(answer)} triggers the sweep and seams`, async () => {
		const inner = new InMemorySignalStore()
		await seedSession(inner)
		const seams = []
		const provider = new EngineSignalProvider(wrapStore(inner, {
			sessionAddresses: async () => answer
		}), { onStoreFailure: (err) => seams.push(err) })
		await provider.identityKeyPair()
		assert.ok(seams.length > 0, 'the sweep attempt surfaces on the seam')
		assert.ok(await inner.loadSession('628222.0'), 'the session survives only because the enumeration cannot name it')
	})
}

test('fix2031 control: a lawful enumeration sweeps the corpse session with no seam', async () => {
	const inner = new InMemorySignalStore()
	await seedSession(inner)
	const seams = []
	const provider = new EngineSignalProvider(inner, { onStoreFailure: (err) => seams.push(err) })
	await provider.identityKeyPair()
	assert.equal(seams.length, 0)
	assert.equal(await inner.loadSession('628222.0'), undefined, 'the foreign-era session was swept')
})

test('fix2031 control: an empty store bootstraps with no seam', async () => {
	const inner = new InMemorySignalStore()
	const seams = []
	await new EngineSignalProvider(inner, { onStoreFailure: (err) => seams.push(err) }).identityKeyPair()
	assert.equal(seams.length, 0)
})
