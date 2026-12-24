// fix2127 (HB-1015 addendum 111): a keys provider answering
// a definitive record ({ acknowledged: false } or a
// non-empty error field) read as present material —
// hasKeys=true, then the patch build misdiagnosed
// requires-app-state-keys. It now takes the provider-failed
// verdict, like false/null. Fully offline.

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

for (const [label, answer] of [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'provider down' }],
	['error-object', { error: { code: 'down' } }]
]) {
	test(`fix2127: a keys() ${label} answer refuses provider-failed`, async () => {
		const { patcher, queries } = makePatcher({ keys: () => answer })
		assert.throws(() => patcher.hasKeys, (err) => err.code === 'service/app-state-provider-failed')
		await assert.rejects(patcher.applyPatch(spec), (err) => err.code === 'service/app-state-provider-failed')
		assert.equal(queries.length, 0)
		patcher.dispose()
	})
}

test('fix2127: a throwing definitive-field getter refuses provider-failed, not raw', () => {
	const answer = {}
	Object.defineProperty(answer, 'error', {
		get() {
			throw new Error('getter boom')
		}
	})
	const { patcher } = makePatcher({ keys: () => answer })
	assert.throws(() => patcher.hasKeys, (err) => err.code === 'service/app-state-provider-failed')
	patcher.dispose()
})

test('fix2127 control: absent, real, and empty-error material stand', async () => {
	const absent = makePatcher({ keys: () => undefined })
	assert.equal(absent.patcher.hasKeys, false)
	absent.patcher.dispose()

	const present = makePatcher({ keys: () => ({ ...testKeys(), error: '' }) })
	assert.equal(present.patcher.hasKeys, true)
	await present.patcher.applyPatch(spec)
	assert.equal(present.queries.length, 1)
	present.patcher.dispose()
})
