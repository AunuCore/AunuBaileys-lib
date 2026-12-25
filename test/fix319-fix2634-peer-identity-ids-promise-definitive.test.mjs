// fix2634 (HB-913 addendum 14): a lawful peerIdentityIds
// enumeration inside a definitive thenable was trusted by the
// fresh-identity sweep with no seam when the container
// stripped its definitive field during adoption. The
// container verdict is taken before adopt, so the enumeration
// fails on the sweep seam exactly like a definitive array
// answer and removes no pin. Fully offline.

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

const SPELLINGS = [
	['error', { error: 'store unavailable' }],
	['errors', { errors: [{ message: 'store unavailable' }] }],
	['acknowledged-false', { acknowledged: false }]
]

// A definitive thenable whose then() strips its own definitive
// fields before fulfilling: judging the container only after
// adoption reads a clean container and trusts the answer, so
// the verdict must be taken before adopt.
const definitiveThenable = (value, fields) => {
	const answer = {
		...fields,
		then(onFulfilled) {
			delete answer.error
			delete answer.errors
			answer.acknowledged = true
			onFulfilled(value)
		}
	}
	return answer
}

const EMPTY_SPELLINGS = [
	{ error: 0 },
	{ error: '', errors: [], acknowledged: true }
]

const emptyThenable = (value, fields) => ({
	...fields,
	then(onFulfilled) {
		onFulfilled(value)
	}
})

const setup = (peerIdentityIds) => {
	const removes = { session: 0, peer: 0 }
	let failures = 0
	const provider = new EngineSignalProvider(
		wrapStore(new InMemorySignalStore(), {
			peerIdentityIds,
			removeSession: async () => { removes.session += 1 },
			removePeerIdentity: async () => { removes.peer += 1 }
		}),
		{ onStoreFailure: () => { failures += 1 } }
	)
	return { provider, removes, failures: () => failures }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2634: a peerIdentityIds list in a definitive ${label} thenable seams and removes no pin`, async () => {
		const rig = setup(() => definitiveThenable(['628333'], fields))
		assert.ok((await rig.provider.registrationId()) > 0, 'the bootstrap still resolves')
		assert.equal(rig.removes.peer, 0)
		assert.equal(rig.failures(), 1)
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2634 control: empty definitive fields ${JSON.stringify(fields)} still sweep`, async () => {
		const rig = setup(() => emptyThenable(['628333'], fields))
		assert.ok((await rig.provider.registrationId()) > 0)
		assert.equal(rig.removes.peer, 1)
		assert.equal(rig.failures(), 0)
	})
}

test('fix2634 control: a plain enumeration still sweeps', async () => {
	const rig = setup(async () => ['628333'])
	assert.ok((await rig.provider.registrationId()) > 0)
	assert.equal(rig.removes.peer, 1)
	assert.equal(rig.failures(), 0)
})

test('fix2634 contrast: a definitive array answer seams and removes no pin', async () => {
	const rig = setup(() => {
		const ids = ['628333']
		ids.error = 'store unavailable'
		return Promise.resolve(ids)
	})
	assert.ok((await rig.provider.registrationId()) > 0)
	assert.equal(rig.removes.peer, 0)
	assert.equal(rig.failures(), 1)
})
