// fix321-appstate-queue-bound.test.mjs — 3.0.21 regression test
// (item 12, HB-982 addendum 99): the per-collection applyPatch
// promise chain had no depth bound, so thousands of patches parked
// behind one stuck query with no refusal or backpressure signal
// (invariant A: every collection is bounded). Fully offline.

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

const spec = (n) => ({
	collection: 'regular_low',
	index: [`628222@s.whatsapp.net`, `MSG${n}`],
	apiVersion: 3,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true)
})

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

test('HB-982 add. 99: patches past the per-collection depth cap refuse with service/queue-full', async () => {
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let queries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => {
			queries += 1
			await gate
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		}
	}
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })

	const settled = []
	const attempts = []
	for (let n = 0; n < 600; n += 1) {
		attempts.push(
			patcher.applyPatch(spec(n)).then(
				() => settled.push({ n, ok: true }),
				(error) => settled.push({ n, ok: false, code: error?.code })
			)
		)
	}
	await flush()

	const refused = settled.filter((entry) => !entry.ok)
	assert.equal(refused.length, 100, 'the 100 patches past the 500 depth cap were refused, not parked')
	assert.ok(
		refused.every((entry) => entry.code === 'service/queue-full'),
		'every refusal is the structured queue-full error'
	)
	assert.equal(settled.filter((entry) => entry.ok).length, 0, 'nothing settled while the query is stuck')
	assert.equal(queries, 1, 'only the head patch reached the wire')

	release()
	await Promise.all(attempts)
	assert.equal(settled.filter((entry) => entry.ok).length, 500, 'the 500 accepted patches all settled after the drain')
	assert.equal(queries, 500, 'each accepted patch sent exactly one query')

	// The depth drained with the settlements: a new patch is
	// accepted again instead of refusing forever.
	await patcher.applyPatch(spec(10_000))
	assert.equal(queries, 501)
	patcher.dispose()
})

test('HB-982 add. 99 control: a short burst under the cap is never refused', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	await Promise.all(Array.from({ length: 20 }, (_, n) => patcher.applyPatch(spec(n))))
	patcher.dispose()
})
