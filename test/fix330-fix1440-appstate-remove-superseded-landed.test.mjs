// fix330-fix1440 — HB-631 addendum 26 (batch 3.0.30 item 73):
// the landed check judged a REMOVE landed only when the
// index was absent, at any live version — so a REMOVE the
// server accepted at v2, reflected in a verified v3 state
// that also re-SET the same index, read as a divergence
// although local state exactly matched the server. The
// REMOVE arm now takes the SET arm's superseded judgement:
// a live version past the accepted one has landed; only a
// fork at the accepted version itself diverges.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}
const isCode = (code) => (err) => err?.code === code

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

const setSpec = {
	collection: 'regular_low',
	index: ['favorites'],
	apiVersion: 5,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true)
}
const removeSpec = { ...setSpec, operation: 'REMOVE' }

class ParkedPort {
	constructor() {
		this.queries = []
		this.deferred = new Promise((resolve) => {
			this.resolve = resolve
		})
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.deferred
	}

	sendNode() {}
}

const seedWithIndex = async () => {
	const port = new ParkedPort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	port.resolve(iqResult([]))
	await patcher.applyPatch(setSpec)
	const seeded = patcher.collectionState('regular_low')
	assert.equal(seeded.version, 1)
	assert.equal(seeded.indexValueMap.size, 1, 'the SET landed its index')
	return { port, patcher, seeded }
}

test('fix1440: a REMOVE superseded by a newer verified state carrying a re-SET has landed', async () => {
	const { port, patcher, seeded } = await seedWithIndex()
	let resolveRemove
	port.deferred = new Promise((resolve) => {
		resolveRemove = resolve
	})
	const run = patcher.applyPatch(removeSpec)
	await flush()
	assert.equal(port.queries.length, 2, 'the REMOVE is in flight')
	// A verified v3 state lands mid-flight: it folds our
	// accepted REMOVE (v2) plus another device's re-SET of
	// the same index, so the index stands present at v3.
	patcher.resyncCollection('regular_low', {
		version: 3,
		hash: new Uint8Array(seeded.hash),
		indexValueMap: new Map(seeded.indexValueMap)
	})
	resolveRemove(iqResult([]))
	await run
	assert.equal(patcher.collectionState('regular_low').version, 3, 'the verified state stands; no false divergence')
	patcher.dispose()
})

test('fix1440 control: a REMOVE reflected at the accepted version still resolves', async () => {
	const { port, patcher, seeded } = await seedWithIndex()
	let resolveRemove
	port.deferred = new Promise((resolve) => {
		resolveRemove = resolve
	})
	const run = patcher.applyPatch(removeSpec)
	await flush()
	patcher.resyncCollection('regular_low', { version: 2, hash: new Uint8Array(128), indexValueMap: new Map() })
	resolveRemove(iqResult([]))
	await run
	assert.equal(patcher.collectionState('regular_low').version, 2)
	patcher.dispose()
})

test('fix1440 control: a fork at the accepted version with the index present still diverges', async () => {
	const { port, patcher, seeded } = await seedWithIndex()
	let resolveRemove
	port.deferred = new Promise((resolve) => {
		resolveRemove = resolve
	})
	const run = patcher.applyPatch(removeSpec)
	await flush()
	// Live v2 carries the index: at the very version our
	// REMOVE was accepted as, the fold never happened —
	// a true fork, not a superseded landing.
	patcher.resyncCollection('regular_low', {
		version: 2,
		hash: new Uint8Array(seeded.hash),
		indexValueMap: new Map(seeded.indexValueMap)
	})
	resolveRemove(iqResult([]))
	await assert.rejects(run, isCode('service/app-state-diverged'))
	patcher.dispose()
})
