// fix323-appstate-port-slot-snapshot.test.mjs — batch
// 3.0.23 item 77 (HB-1004 addendum 221): AppStatePatcher
// validated port.query once at construction, then read
// `this.port.query` live at every send — a query getter
// flipping after construction (or a mutated shared port)
// threw a raw TypeError out of applyPatch. The slot is
// now snapshotted and bound at construction.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { AppStatePatcher } from '../dist/esm/services/appstate.js'

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array([9]),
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
	actionInner: new Uint8Array([1])
}

const iqResult = () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })

test('HB-1004 add.221: a query getter flipping after construction cannot break applyPatch', async () => {
	let reads = 0
	const queries = []
	const port = {
		get query() {
			reads += 1
			if (reads === 1) {
				return async (node) => {
					queries.push(node)
					return iqResult()
				}
			}
			return 42
		}
	}
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	await patcher.applyPatch(spec)
	assert.equal(queries.length, 1, 'the snapshotted query carried the patch')
	assert.equal(patcher.collectionState('regular_low').version, 1)
})

test('HB-1004 add.221: mutating the shared port object after construction does not retarget sends', async () => {
	const queries = []
	const port = {
		query: async (node) => {
			queries.push(node)
			return iqResult()
		}
	}
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	port.query = async () => {
		throw new Error('retargeted')
	}
	await patcher.applyPatch(spec)
	assert.equal(queries.length, 1)
	assert.equal(patcher.collectionState('regular_low').version, 1)
})

test('HB-1004 add.221: fetchCollections rides the same snapshot', async () => {
	let reads = 0
	const port = {
		get query() {
			reads += 1
			if (reads === 1) {
				return async () => iqResult()
			}
			return 42
		}
	}
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const result = await patcher.fetchCollections(['regular_low'])
	assert.deepEqual(result.failed, ['regular_low'], 'an empty answer fails the collection, structured — no raw flip throw')
})
