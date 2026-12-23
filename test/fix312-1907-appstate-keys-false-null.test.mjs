// fix1907 (HB-1015 addendum 70): callKeys read a false/null
// keys() answer as present for hasKeys and as absent for
// applyPatch, misdiagnosing it as requires-app-state-keys.
// A false/null answer now refuses app-state-provider-failed
// on both surfaces; undefined stays absent. Fully offline.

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
	test(`fix1907: a keys() answer of ${String(answer)} refuses provider-failed on both surfaces`, async () => {
		const { patcher, queries } = makePatcher({ keys: () => answer })
		assert.throws(() => patcher.hasKeys, (err) => err.code === 'service/app-state-provider-failed')
		await assert.rejects(patcher.applyPatch(spec), (err) => err.code === 'service/app-state-provider-failed')
		assert.equal(queries.length, 0)
		patcher.dispose()
	})
}

test('fix1907 control: undefined keys stay absent, real keys stay present', async () => {
	const absent = makePatcher({ keys: () => undefined })
	assert.equal(absent.patcher.hasKeys, false)
	await assert.rejects(absent.patcher.applyPatch(spec), (err) => err.code === 'service/requires-app-state-keys')
	absent.patcher.dispose()

	const present = makePatcher({ keys: () => testKeys() })
	assert.equal(present.patcher.hasKeys, true)
	await present.patcher.applyPatch(spec)
	assert.equal(present.queries.length, 1)
	present.patcher.dispose()
})
