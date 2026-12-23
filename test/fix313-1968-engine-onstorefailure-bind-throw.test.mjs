// fix1968 (HB-775 addendum 32): an onStoreFailure hook whose bind
// throws passed the liveness verdict and exploded raw from the
// constructor. The bind failure is now the structured
// invalid-argument verdict. Offline.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

test('fix1968: a bind-throwing onStoreFailure hook refuses invalid-argument', () => {
	const hook = () => undefined
	Object.defineProperty(hook, 'bind', {
		value: () => {
			throw new Error('bind boom')
		}
	})
	assert.throws(
		() => new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure: hook }),
		(err) => err.code === 'signal/invalid-argument'
	)
})

test('fix1968 control: a normal hook constructs', () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure: () => undefined })
	assert.ok(provider)
})

test('fix1968 control: a non-function hook still refuses invalid-argument', () => {
	assert.throws(
		() => new EngineSignalProvider(new InMemorySignalStore(), { onStoreFailure: 'nope' }),
		(err) => err.code === 'signal/invalid-argument'
	)
})
