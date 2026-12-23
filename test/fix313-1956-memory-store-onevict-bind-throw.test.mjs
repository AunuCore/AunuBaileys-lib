// fix1956 (HB-775 addendum 31): a throwing onEvict bind escaped
// the InMemorySignalStore constructor as a raw host Error. It
// now earns config/invalid-eviction-hook like its siblings.

import assert from 'node:assert/strict'
import test from 'node:test'

import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

test('fix1956: a throwing onEvict bind refuses structured', () => {
	const hook = () => {}
	Object.defineProperty(hook, 'bind', {
		get() {
			throw new Error('bind boom')
		}
	})
	assert.throws(
		() => new InMemorySignalStore({ onEvict: hook }),
		(err) => err.code === 'config/invalid-eviction-hook'
	)
})

test('fix1956 control: a plain onEvict hook still constructs', () => {
	const store = new InMemorySignalStore({ onEvict: () => {} })
	assert.ok(store)
	assert.ok(new InMemorySignalStore())
})
