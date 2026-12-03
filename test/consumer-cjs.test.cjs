// Consumer smoke test (CommonJS): require() the built package by name
// through its exports map, exactly like an external CJS consumer would.

const assert = require('node:assert/strict')
const test = require('node:test')

// The package is consumed by the name its own package.json declares:
// 'aunucore-v3' in the development tree, '@aunucore/baileys' in the
// published package — the exports map is identical either way.
const packageName = require('../package.json').name
const lib = require(packageName)
const codec = require(packageName + '/codec')

test('cjs consumer: main entry exposes the kernel surface', () => {
	const node = { tag: 'a', attrs: { zz: '123@s.whatsapp.net' } }
	assert.deepEqual(lib.decodeNode(lib.encodeNode(node)), node)
	assert.equal(typeof lib.TypedBus, 'function')
	assert.equal(typeof lib.UnconnectedSignalProvider, 'function')
	const err = new lib.KernelError('test/x', 'probe')
	assert.equal(err.code, 'test/x')
})

test('cjs consumer: codec subpath resolves', () => {
	const node = { tag: 'message', attrs: { id: 'S1' } }
	assert.deepEqual(codec.decodeNode(codec.encodeNode(node)), node)
})
