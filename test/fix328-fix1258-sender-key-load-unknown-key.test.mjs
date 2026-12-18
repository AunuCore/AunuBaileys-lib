// fix328-fix1258-sender-key-load-unknown-key.test.mjs
// HB-729 add.50: the sender-key load guard read named
// fields without closing the key set — a typo'd key was
// silently dropped by the snapshot rebuild, so an own
// state lost its signing key and createGroupSession
// minted over the live chain with no corrupt verdict.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const codeOf = async (fn) => {
	try {
		await fn()
		return 'OK'
	} catch (err) {
		return err?.code ?? 'unknown'
	}
}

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
const wrapStore = (base, overrides = {}) => {
	const wrapper = {}
	for (const method of METHODS) {
		wrapper[method] = (...args) => base[method](...args)
	}
	return Object.assign(wrapper, overrides)
}

test('fix1258 control: a clean own state encrypts and re-creates idempotently', async () => {
	const base = new InMemorySignalStore()
	const p = new EngineSignalProvider(base)
	const created = await p.createGroupSession('111@g.us')
	const control = new EngineSignalProvider(wrapStore(base))
	assert.equal(await codeOf(() => control.encryptForGroup('111@g.us', new TextEncoder().encode('halo'))), 'OK')
	const recreated = await control.createGroupSession('111@g.us')
	assert.equal(recreated.keyId, created.keyId)
})

test('fix1258: a typo signingPrivatekey key is a corrupt state, not a silent mint', async () => {
	const base = new InMemorySignalStore()
	const p = new EngineSignalProvider(base)
	const created = await p.createGroupSession('111@g.us')
	const store = wrapStore(base, {
		loadSenderKeyState: async (stateKey) => {
			const state = await base.loadSenderKeyState(stateKey)
			if (stateKey !== 'own:111@g.us' || !state) return state
			const { signingPrivateKey, ...rest } = state
			return { ...rest, signingPrivatekey: signingPrivateKey }
		}
	})
	const p2 = new EngineSignalProvider(store)
	assert.equal(await codeOf(() => p2.encryptForGroup('111@g.us', new TextEncoder().encode('halo'))), 'signal/corrupt-sender-key-state')
	// Creation heals a corrupt own slot by minting over it
	// (HB-695 add.9) — but now through the corrupt path:
	// the old key id is retired, not silently replaced.
	const recreated = await p2.createGroupSession('111@g.us')
	assert.notEqual(recreated.keyId, created.keyId)
	const retired = await base.loadRetiredSenderKeyIds('own:111@g.us')
	assert.ok(retired.includes(created.keyId), 'the corrupt chain id was retired before the heal mint')
})

test('fix1258: an unknown key on a skipped entry is a corrupt state', async () => {
	const base = new InMemorySignalStore()
	const p = new EngineSignalProvider(base)
	await p.createGroupSession('222@g.us')
	await p.encryptForGroup('222@g.us', new TextEncoder().encode('advance'))
	const store = wrapStore(base, {
		loadSenderKeyState: async (stateKey) => {
			const state = await base.loadSenderKeyState(stateKey)
			if (stateKey !== 'own:222@g.us' || !state) return state
			return { ...state, skippedMessageKeys: [{ iteration: 0, messageKey: new Uint8Array(32).fill(7), typoKey: 1 }] }
		}
	})
	const p2 = new EngineSignalProvider(store)
	assert.equal(await codeOf(() => p2.encryptForGroup('222@g.us', new TextEncoder().encode('halo'))), 'signal/corrupt-sender-key-state')
})
