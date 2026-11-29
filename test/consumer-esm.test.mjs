// Consumer smoke test (ESM): import the built package by name through
// its exports map, exactly like an external ESM consumer would.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	KernelError,
	TypedBus,
	UnconnectedSignalProvider,
	decodeNode,
	encodeNode
} from '@aunucore/baileys'
import { decodeNode as decodeViaSubpath, encodeNode as encodeViaSubpath } from '@aunucore/baileys/codec'

test('esm consumer: main entry exposes the kernel surface', () => {
	const node = { tag: 'a', attrs: { zz: '123@s.whatsapp.net' } }
	assert.deepEqual(decodeNode(encodeNode(node)), node)
	assert.equal(typeof TypedBus, 'function')
	assert.equal(typeof UnconnectedSignalProvider, 'function')
	assert.equal(new KernelError('test/x', 'probe').code, 'test/x')
})

test('esm consumer: codec subpath resolves to the same codec', () => {
	const node = { tag: 'message', attrs: { id: 'S1' } }
	assert.deepEqual(decodeViaSubpath(encodeViaSubpath(node)), node)
})
