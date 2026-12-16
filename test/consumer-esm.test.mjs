// Consumer smoke test (ESM): import the built package by name through
// its exports map, exactly like an external ESM consumer would.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createRequire } from 'node:module'

// The package is consumed by the name its own package.json declares:
// 'aunucore-v3' in the development tree, '@aunucore/baileys' in the
// published package — the exports map is identical either way.
const packageName = createRequire(import.meta.url)('../package.json').name
const { KernelError, TypedBus, UnconnectedSignalProvider, decodeNode, encodeNode } = await import(packageName)
const { decodeNode: decodeViaSubpath, encodeNode: encodeViaSubpath } = await import(packageName + '/codec')

test('esm consumer: main entry exposes the kernel surface', () => {
	const node = { tag: 'a', attrs: { zz: '628123@s.whatsapp.net' } }
	assert.deepEqual(decodeNode(encodeNode(node)), node)
	assert.equal(typeof TypedBus, 'function')
	assert.equal(typeof UnconnectedSignalProvider, 'function')
	assert.equal(new KernelError('test/x', 'probe').code, 'test/x')
})

test('esm consumer: codec subpath resolves to the same codec', () => {
	const node = { tag: 'message', attrs: { id: 'S1' } }
	assert.deepEqual(decodeViaSubpath(encodeViaSubpath(node)), node)
})
