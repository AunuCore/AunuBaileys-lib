// fix2074 (HB-625 addendum 24): both bundled stores keyed
// group sender-key holders by the generic entry-key domain,
// so a departure baseline landed under ghost spellings the
// provider can never load. The key now takes the provider's
// group-id domain in save and load. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const HOLDERS = { keyId: 1, holders: ['628111.0'] }
const GHOSTS = ['999@newsletter', '00123@g.us', '123:5@g.us', '0@g.us', `${'1'.repeat(300)}@g.us`, 'abc@g.us']

for (const ghost of GHOSTS) {
	test(`fix2074: ghost holders key ${ghost.slice(0, 24)} refuses in both stores`, async () => {
		const memory = new InMemorySignalStore()
		await assert.rejects(memory.saveGroupSenderKeyHolders(ghost, HOLDERS), (err) => err.code === 'signal/invalid-record')
		await assert.rejects(memory.loadGroupSenderKeyHolders(ghost), (err) => err.code === 'signal/invalid-record')

		const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore
		await assert.rejects(adapter.saveGroupSenderKeyHolders(ghost, HOLDERS), (err) => err.code === 'auth-state/invalid-id')
		await assert.rejects(adapter.loadGroupSenderKeyHolders(ghost), (err) => err.code === 'auth-state/invalid-id')
	})
}

test('fix2074 control: canonical group and bare host ids still save and load', async () => {
	for (const groupId of ['123@g.us', '120363000000000000-1234567890@g.us', 'host-chosen-group']) {
		const memory = new InMemorySignalStore()
		await memory.saveGroupSenderKeyHolders(groupId, HOLDERS)
		assert.deepEqual((await memory.loadGroupSenderKeyHolders(groupId)).holders, ['628111.0'])

		const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore
		await adapter.saveGroupSenderKeyHolders(groupId, HOLDERS)
		assert.deepEqual((await adapter.loadGroupSenderKeyHolders(groupId)).holders, ['628111.0'])
	}
})
