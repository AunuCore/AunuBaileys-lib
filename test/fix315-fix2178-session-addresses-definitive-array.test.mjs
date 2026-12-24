// fix2178 (HB-913 addendum 10): a lawful session-address
// or peer-identity enumeration carrying a definitive field
// (a non-empty error, or acknowledged:false) was trusted
// by the fresh-identity sweep — sessions and pins were
// removed on a list the store declared failed to read.
// The enumeration now fails on the same seam as a non-array
// answer: the bootstrap resolves, nothing is removed.
// Fully offline.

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

const withDefinitive = (ids, field) => {
	const answer = [...ids]
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const freshProvider = (overrides) => {
	const removes = { session: 0, peer: 0 }
	const provider = new EngineSignalProvider(wrapStore(new InMemorySignalStore(), {
		removeSession: async () => {
			removes.session += 1
		},
		removePeerIdentity: async () => {
			removes.peer += 1
		},
		...overrides
	}))
	return { provider, removes }
}

for (const field of ['error', 'acknowledged']) {
	test(`fix2178: a sessionAddresses array with a definitive ${field} field removes nothing`, async () => {
		const { provider, removes } = freshProvider({
			sessionAddresses: async () => withDefinitive(['628222.0'], field)
		})
		assert.ok((await provider.registrationId()) > 0)
		assert.equal(removes.session, 0)
	})

	test(`fix2178: a peerIdentityIds array with a definitive ${field} field removes nothing`, async () => {
		const { provider, removes } = freshProvider({
			peerIdentityIds: async () => withDefinitive(['628333'], field)
		})
		assert.ok((await provider.registrationId()) > 0)
		assert.equal(removes.peer, 0)
	})
}

test('fix2178 control: plain lawful enumerations still sweep', async () => {
	const sessions = freshProvider({
		sessionAddresses: async () => ['628222.0']
	})
	assert.ok((await sessions.provider.registrationId()) > 0)
	assert.equal(sessions.removes.session, 1)

	const peers = freshProvider({
		peerIdentityIds: async () => ['628333']
	})
	assert.ok((await peers.provider.registrationId()) > 0)
	assert.equal(peers.removes.peer, 1)
})

test('fix2178 contrast: an error-only enumeration still removes nothing', async () => {
	const { provider, removes } = freshProvider({
		sessionAddresses: async () => ({ error: 'store unavailable' })
	})
	assert.ok((await provider.registrationId()) > 0)
	assert.equal(removes.session, 0)
})
