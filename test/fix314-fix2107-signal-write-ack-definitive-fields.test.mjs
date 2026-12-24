// fix2107 (HB-1015 addendum 108): a signal store write
// answering a definitive record (acknowledged:false or a
// non-empty error field) read as written, handing pre-keys
// to a peer whose private keys never landed. It now refuses
// signal/store-failed like false/null; lawful record acks
// stay lawful. Fully offline.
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

const DEFINITIVE = [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'disk full' }]
]

for (const [label, ack] of DEFINITIVE) {
	test(`fix2107: a savePreKey ${label} record refuses, nothing handed out or stored`, async () => {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			savePreKey: async () => ack
		}))
		await assert.rejects(provider.generatePreKeys(1, 2), (err) => err.code === 'signal/store-failed')
		assert.deepEqual(await inner.preKeyIds(), [], 'no private key landed')
	})
}

test('fix2107 control: lawful write record acks store the pre-keys', async () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { acknowledged: true, error: null }]) {
		const inner = new InMemorySignalStore()
		const provider = new EngineSignalProvider(wrapStore(inner, {
			savePreKey: async (record) => {
				await inner.savePreKey(record)
				return ack
			}
		}))
		const handedOut = await provider.generatePreKeys(1, 2)
		assert.equal(handedOut.length, 2)
		const storedIds = await inner.preKeyIds()
		for (const record of handedOut) assert.ok(storedIds.includes(record.keyId), 'handed-out key stored')
	}
})
