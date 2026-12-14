// fix323-appstate-deviceindex-ceiling.test.mjs — batch
// 3.0.23 item 97 (HB-974 addendum 45): the app-state
// patch deviceIndex guard accepted any non-negative safe
// integer, but deviceIndex is a JID device index and the
// widest wire device field is a uint16 (formatJid
// refuses past 65535) — a larger index named a device no
// address in this tree can represent. The uint16 ceiling
// now binds.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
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

const patcher = () =>
	new AppStatePatcher({ query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }, { keys: () => testKeys() })

const spec = (deviceIndex) => ({
	collection: 'regular_low',
	index: ['favorites'],
	apiVersion: 5,
	operation: 'SET',
	actionField: 56,
	actionInner: new Uint8Array([1]),
	deviceIndex
})

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('HB-974 add.45: device indexes past the uint16 wire range refuse structured', () => {
	const p = patcher()
	assert.throws(() => p.buildPatchNode(spec(65_536)), hasCode('service/invalid-request'))
	assert.throws(() => p.buildPatchNode(spec(Number.MAX_SAFE_INTEGER)), hasCode('service/invalid-request'))
})

test('HB-974 add.45 control: device indexes inside the wire range build', () => {
	const p = patcher()
	assert.ok(p.buildPatchNode(spec(65_535)))
	assert.ok(p.buildPatchNode(spec(0)))
	assert.ok(p.buildPatchNode(spec(3)))
	assert.throws(() => p.buildPatchNode(spec(-1)), hasCode('service/invalid-request'))
})
