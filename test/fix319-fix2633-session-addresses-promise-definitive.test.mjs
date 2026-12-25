// fix2633 (HB-913 addendum 13): a lawful sessionAddresses
// enumeration inside a definitive thenable was trusted by the
// fresh-identity sweep with no seam when the container
// stripped its definitive field during adoption. The
// container verdict is taken before adopt, so the enumeration
// fails on the sweep seam exactly like a definitive array
// answer and removes nothing. Fully offline.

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

const setup = (sessionAddresses) => {
	const removes = { session: 0, peer: 0 }
	let failures = 0
	const provider = new EngineSignalProvider(
		wrapStore(new InMemorySignalStore(), {
			sessionAddresses,
			removeSession: async () => { removes.session += 1 },
			removePeerIdentity: async () => { removes.peer += 1 }
		}),
		{ onStoreFailure: () => { failures += 1 } }
	)
	return { provider, removes, failures: () => failures }
}

for (const [label, fields] of SPELLINGS) {
	test(`fix2633: a sessionAddresses list in a definitive ${label} thenable seams and removes nothing`, async () => {
		const rig = setup(() => definitiveThenable(['628222.0'], fields))
		assert.ok((await rig.provider.registrationId()) > 0, 'the bootstrap still resolves')
		assert.equal(rig.removes.session, 0)
		assert.equal(rig.failures(), 1)
	})
}

for (const fields of EMPTY_SPELLINGS) {
	test(`fix2633 control: empty definitive fields ${JSON.stringify(fields)} still sweep`, async () => {
		const rig = setup(() => emptyThenable(['628222.0'], fields))
		assert.ok((await rig.provider.registrationId()) > 0)
		assert.equal(rig.removes.session, 1)
		assert.equal(rig.failures(), 0)
	})
}

test('fix2633 control: a plain enumeration still sweeps', async () => {
	const rig = setup(async () => ['628222.0'])
	assert.ok((await rig.provider.registrationId()) > 0)
	assert.equal(rig.removes.session, 1)
	assert.equal(rig.failures(), 0)
})

test('fix2633 contrast: a definitive array answer seams and removes nothing', async () => {
	const rig = setup(() => {
		const ids = ['628222.0']
		ids.error = 'store unavailable'
		return Promise.resolve(ids)
	})
	assert.ok((await rig.provider.registrationId()) > 0)
	assert.equal(rig.removes.session, 0)
	assert.equal(rig.failures(), 1)
})
