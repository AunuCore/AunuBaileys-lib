// fix321-end-orphan-save-successor.test.mjs — HB-948 add. 4.
// A save abandoned by end()'s per-save bound landed after a
// successor client had already stored its credentials, regressing
// the shared store to the ended client's snapshot; the HB-924
// repair is skipped after end(), so nothing converged it back.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const rawCreds = (meId, registrationId) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId,
		...(meId ? { me: { id: meId, name: 'Rig User' } } : {})
	}
}

class GatedFirstSaveStore extends MemoryCredsStore {
	constructor() {
		super()
		this.saveCalls = 0
		this.landed = []
		this.firstGate = new Promise((resolve) => {
			this.releaseFirst = resolve
		})
	}

	async save(creds) {
		this.saveCalls += 1
		if (this.saveCalls === 1) {
			await this.firstGate
		}
		await super.save(creds)
		this.landed.push(creds)
	}
}

test('HB-948 add. 4: an orphan save landing after end() cannot overwrite the successor', async () => {
	const rig = await startFakeServer({
		script: (node) =>
			node.tag === 'iq' && node.attrs?.id
				? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
				: undefined
	})
	const store = new GatedFirstSaveStore()
	const makeClient = (extra = {}) =>
		createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			fetchLatestVersion: async () => [2, 3000, 1056665813],
			credsStore: store,
			credsLoadTimeoutMs: 60,
			reconnect: { enabled: false },
			...extra
		})
	const first = makeClient({ initialCreds: rawCreds(undefined, 1111) })
	const second = makeClient()
	try {
		await first.connect()
		assert.equal(first.session.state(), 'awaiting-scan')
		// Save A parks on the gate past the 60 ms budget: the
		// completion rejects while the underlying write lives on.
		await assert.rejects(
			() => first.completePairing(rawCreds('6281111111111@s.whatsapp.net', 1111)),
			(err) => err && err.code === 'session/creds-save-failed'
		)
		assert.equal(store.saveCalls, 1)
		assert.equal(store.landed.length, 0)
		// end() returns on its per-save bound with save A in flight.
		await first.end()
		assert.equal(store.landed.length, 0, 'save A is still parked after end() returned')

		// The successor pairs and stores B.
		await second.connect()
		assert.equal(second.session.state(), 'awaiting-scan')
		await second.completePairing(rawCreds('6282222222222@s.whatsapp.net', 2222))
		assert.equal(store.landed.at(-1).me.id, '6282222222222@s.whatsapp.net')

		// Save A finally lands.
		store.releaseFirst()
		await sleep(400)
		const loaded = await store.load()
		assert.equal(loaded.me.id, '6282222222222@s.whatsapp.net', 'the orphan landing must not regress the store to A')
		assert.equal(loaded.registrationId, 2222)
	} finally {
		await first.end().catch(() => {})
		await second.end().catch(() => {})
		await rig.close()
	}
})
