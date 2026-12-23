// fix1906 (HB-1015 addendum 69): stateFor/stateForPreview read
// a false/null state() answer as absent and adopted a fresh
// version-0 state, diverging the LT hash from the provider's
// held state. A false/null answer now refuses
// app-state-provider-failed; undefined stays fresh. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createHash } from 'node:crypto'

import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	}
}
const spec = {
	collection: 'regular_low',
	index: ['favorites'],
	apiVersion: 5,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true)
}
const makePatcher = (provider) => {
	const queries = []
	const port = {
		query: async (queried) => {
			queries.push(queried)
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		}
	}
	return { patcher: new AppStatePatcher(port, provider), queries }
}

for (const answer of [false, null]) {
	test(`fix1906: a state() answer of ${String(answer)} refuses provider-failed, no state stored`, async () => {
		const { patcher, queries } = makePatcher({ keys: () => testKeys(), state: () => answer })
		await assert.rejects(patcher.applyPatch(spec), (err) => err.code === 'service/app-state-provider-failed')
		assert.equal(patcher.collectionState('regular_low'), undefined, 'no fresh state adopted')
		assert.equal(queries.length, 0, 'no patch departed from version 0')
		assert.throws(() => patcher.buildPatchNode(spec), (err) => err.code === 'service/app-state-provider-failed')
		patcher.dispose()
	})
}

test('fix1906 control: an undefined state() answer stays fresh and patches', async () => {
	const { patcher, queries } = makePatcher({ keys: () => testKeys(), state: () => undefined })
	await patcher.applyPatch(spec)
	assert.equal(queries.length, 1)
	assert.equal(patcher.collectionState('regular_low').version, 1)
	patcher.dispose()
})

test('fix1906 control: a held version-7 state still builds on version 7', async () => {
	const { patcher, queries } = makePatcher({
		keys: () => testKeys(),
		state: () => ({ version: 7, hash: new Uint8Array(128), indexValueMap: new Map() })
	})
	await patcher.applyPatch(spec)
	assert.equal(queries.length, 1)
	assert.equal(patcher.collectionState('regular_low').version, 8)
	patcher.dispose()
})
