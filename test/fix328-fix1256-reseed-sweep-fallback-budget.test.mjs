// fix328-fix1256-reseed-sweep-fallback-budget.test.mjs
// HB-864 add.2: the reseed sweep's probing fallback
// materialised the whole 1..highestOldId range and paid
// one store load per id — 300.001 loads for a sparse
// store at maxId 300.000 while the identity chain stayed
// blocked.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const METHODS = [
	'loadIdentity', 'saveIdentity', 'loadRegistrationId', 'saveRegistrationId',
	'loadPreKey', 'savePreKey', 'removePreKey', 'preKeyIds',
	'loadSignedPreKey', 'saveSignedPreKey', 'signedPreKeyIds',
	'sessionAddresses', 'peerIdentityIds', 'loadPreKeyHighWater', 'savePreKeyHighWater',
	'loadSession', 'saveSession', 'removeSession',
	'loadPeerIdentity', 'savePeerIdentity', 'removePeerIdentity',
	'loadSenderKeyState', 'saveSenderKeyState', 'senderKeyStateKeys',
	'loadRetiredSenderKeyIds', 'saveRetiredSenderKeyIds',
	'loadGroupSenderKeyHolders', 'saveGroupSenderKeyHolders',
	'loadSessionPruneTombstones', 'saveSessionPruneTombstones'
]
const wrapStore = (base, overrides = {}, omit = []) => {
	const wrapper = {}
	for (const method of METHODS) {
		if (omit.includes(method)) continue
		wrapper[method] = (...args) => base[method](...args)
	}
	return Object.assign(wrapper, overrides)
}

const freshSeed = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	return { identity: await donor.identityKeyPair(), registrationId: await donor.registrationId() }
}

const MAXID = 300_000
const setup = async (enumeration) => {
	const base = new InMemorySignalStore()
	const counter = { loads: 0 }
	const store = wrapStore(
		base,
		{
			loadSignedPreKey: (id) => {
				if (id !== undefined) counter.loads += 1
				return base.loadSignedPreKey(id)
			}
		},
		enumeration ? [] : ['signedPreKeyIds']
	)
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	await provider.generateSignedPreKey(MAXID)
	counter.loads = 0
	return { provider, counter }
}

test('fix1256: the no-enumeration reseed sweep stays within the probe budget', async () => {
	const seed = await freshSeed()
	const { provider, counter } = await setup(false)
	await provider.reseedIdentity(seed)
	assert.ok(counter.loads <= 1010, `reseed paid ${counter.loads} signed-pre-key loads, past the 1000-id probe budget`)
})

test('fix1256 control: the enumeration reseed sweep stays sparse', async () => {
	const seed = await freshSeed()
	const { provider, counter } = await setup(true)
	await provider.reseedIdentity(seed)
	assert.ok(counter.loads <= 10, `enumeration sweep paid ${counter.loads} loads`)
})
