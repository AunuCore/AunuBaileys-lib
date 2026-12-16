// Follow-up 3 regression tests for the app-state service: the value
// encryption key length gate (HB-539). Fully offline — key material is
// fabricated locally and the SessionPort is never reached on the failing
// paths, because requireKeys runs before any stanza is built.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())

const keysWithEncLength = (encLen) => ({
	keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
	indexKey: seed('index'),
	valueEncryptionKey: seed('enc').subarray(0, encLen),
	valueMacKey: seed('vmac'),
	snapshotMacKey: seed('smac'),
	patchMacKey: seed('pmac')
})

const port = {
	query: async () => {
		throw new Error('the port must not be reached when key material is unusable')
	}
}

const spec = {
	collection: 'regular_low',
	index: ['628222@s.whatsapp.net'],
	apiVersion: 3,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true)
}

const buildWith = (keys) => new AppStatePatcher(port, { keys: () => keys }).buildPatchNode(spec)

test('HB-539: a 32-byte valueEncryptionKey builds a patch node (control)', () => {
	const built = buildWith(keysWithEncLength(32))
	assert.ok(built !== undefined && built !== null)
})

test('HB-539: a 16-byte valueEncryptionKey is rejected with the structured keys error, not a raw RangeError', () => {
	assert.throws(
		() => buildWith(keysWithEncLength(16)),
		(err) => {
			assert.ok(err instanceof KernelError, `expected a KernelError, got ${err?.constructor?.name}: ${err?.message}`)
			assert.equal(err.code, 'service/requires-app-state-keys')
			return true
		}
	)
})

test('HB-539: a 24-byte valueEncryptionKey is rejected with the structured keys error, not a raw RangeError', () => {
	assert.throws(
		() => buildWith(keysWithEncLength(24)),
		(err) => {
			assert.ok(err instanceof KernelError, `expected a KernelError, got ${err?.constructor?.name}: ${err?.message}`)
			assert.equal(err.code, 'service/requires-app-state-keys')
			return true
		}
	)
})

test('HB-539: an over-long 48-byte valueEncryptionKey is rejected with the structured keys error', () => {
	const keys = keysWithEncLength(32)
	keys.valueEncryptionKey = new Uint8Array(48)
	assert.throws(
		() => buildWith(keys),
		(err) => {
			assert.ok(err instanceof KernelError, `expected a KernelError, got ${err?.constructor?.name}: ${err?.message}`)
			assert.equal(err.code, 'service/requires-app-state-keys')
			return true
		}
	)
})

test('HB-539: a short MAC key stays accepted — only the cipher key is length-gated', () => {
	const keys = keysWithEncLength(32)
	keys.valueMacKey = seed('vmac').subarray(0, 16)
	const built = buildWith(keys)
	assert.ok(built !== undefined && built !== null)
})
