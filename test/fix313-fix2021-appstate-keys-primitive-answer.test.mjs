// fix2021 (HB-1015 addendum 100): a primitive/array keys()
// answer read as present for hasKeys and as absent for
// applyPatch, misdiagnosing it as requires-app-state-keys.
// Every primitive/array answer now refuses
// app-state-provider-failed on both surfaces; only
// undefined is absent. Fully offline.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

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

for (const [label, answer] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', NaN], ['array', []], ['false', false], ['null', null]]) {
	test(`fix2021: a keys() answer of ${label} refuses provider-failed on both surfaces`, async () => {
		const { patcher, queries } = makePatcher({ keys: () => answer })
		assert.throws(() => patcher.hasKeys, (err) => err.code === 'service/app-state-provider-failed')
		await assert.rejects(patcher.applyPatch(spec), (err) => err.code === 'service/app-state-provider-failed')
		assert.equal(queries.length, 0)
		patcher.dispose()
	})
}

test('fix2021 control: undefined keys stay absent, real keys stay present', async () => {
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
