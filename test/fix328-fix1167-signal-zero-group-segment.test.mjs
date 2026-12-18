// fix328-fix1167 — batch 3.0.28 item 1 (HB-849 addendum 35):
// the signal mirror of the group-id choke accepted a "0"
// segment ('0@g.us', '0-<ts>@g.us', '<creator>-0@g.us') that
// the groups/communities choke points refuse, installing
// fully working sender-key state under a ghost spelling no
// canonical lookup can name. The signal judgement now
// refuses a "0" segment exactly like the canonical choke.
// Trials fail without the fix; controls pin ordinary,
// legacy and bare-opaque ids.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

const invalidGroupId = (error) => error instanceof SignalError && error.code === 'signal/invalid-group-id'

test('fix1167: a zero group segment refuses at the signal boundary', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(provider.createGroupSession('0@g.us'), invalidGroupId)
	await assert.rejects(provider.createGroupSession('0-1690000000@g.us'), invalidGroupId)
	await assert.rejects(provider.createGroupSession('628222-0@g.us'), invalidGroupId)
})

test('fix1167: no ghost sender-key state installs under 0@g.us', async () => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(sender.createGroupSession('0@g.us'), invalidGroupId)
	await assert.rejects(provider.processGroupDistribution('0@g.us', '628333', new Uint8Array([1, 2, 3])), invalidGroupId)
	const keys = await store.senderKeyStateKeys()
	assert.deepEqual(keys.filter((key) => key.includes('0@g.us')), [])
})

test('fix1167 controls: ordinary, legacy and bare ids still bind', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const modern = await provider.createGroupSession('120363123456789012@g.us')
	assert.equal(typeof modern.keyId, 'number')
	const legacy = await provider.createGroupSession('628222-1690000000@g.us')
	assert.equal(typeof legacy.keyId, 'number')
	const bare = await provider.createGroupSession('host-group-1')
	assert.equal(typeof bare.keyId, 'number')
	await assert.rejects(provider.createGroupSession(`${'9'.repeat(33)}@g.us`), invalidGroupId)
})
