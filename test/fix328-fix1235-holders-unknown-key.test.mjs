// fix1235 (HB-729 add. 49): a holders snapshot carrying an unknown
// key (typo `holderAccount`) was accepted and the departure baseline
// silently dropped. The key set is closed at save and load.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

const codeOf = async (fn) => {
	try { await fn(); return 'OK' } catch (err) { return err?.code ?? 'unknown' }
}

test('fix1235: typo key is refused at save, baseline not dropped', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.identityKeyPair()
	assert.equal(
		await codeOf(() => provider.saveGroupSenderKeyHolders('222@g.us', { keyId: 1, holders: ['628111.0'], holderAccount: ['628111'] })),
		'signal/invalid-argument'
	)
})

test('fix1235: unknown key in a stored snapshot is refused at load', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	await provider.saveGroupSenderKeyHolders('222@g.us', { keyId: 1, holders: ['628111.0'], holderAccounts: ['628111'] })
	// Corrupt the stored snapshot past the save guard, as a foreign
	// restore could: rename the baseline key.
	const stored = store.groupSenderKeyHolders.get('222@g.us')
	assert.ok(stored)
	const corrupted = { ...stored, holderAccount: stored.holderAccounts }
	delete corrupted.holderAccounts
	store.groupSenderKeyHolders.set('222@g.us', corrupted)
	// A foreign store answers the raw record (the bundled store's
	// load copy would strip the unknown key before the provider
	// judges it); the provider's load validation is the guard.
	store.loadGroupSenderKeyHolders = async () => corrupted
	// A fresh provider re-reads the slot: the corrupt verdict takes
	// the HB-1044 add. 12 recovery (rotate + fresh empty baseline)
	// instead of serving the baseline-less snapshot as healthy.
	const fresh = new EngineSignalProvider(store)
	const loaded = await fresh.loadGroupSenderKeyHolders('222@g.us')
	assert.deepEqual(loaded?.holders, [], 'corrupt snapshot is not served as a healthy baseline')
	assert.equal(loaded?.holderAccounts, undefined)
})

test('fix1235 control: well-formed snapshot saves and loads with baseline', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.identityKeyPair()
	assert.equal(await codeOf(() => provider.saveGroupSenderKeyHolders('222@g.us', { keyId: 1, holders: ['628111.0'], holderAccounts: ['628111'] })), 'OK')
	const loaded = await provider.loadGroupSenderKeyHolders('222@g.us')
	assert.deepEqual(loaded?.holderAccounts, ['628111'])
})
