// fix321-pairing-hello-ephemeral-subarray.test.mjs — HB-1004 add. 191.
// buildPairingCompanionHelloNode copied the ephemeral key through
// the host view's own subarray member: a throwing shadow escaped
// raw from the public builder.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildPairingCompanionHelloNode } from '../dist/esm/kernel/session/index.js'

test('HB-1004 add. 191: a throwing subarray shadow does not escape raw', () => {
	const view = new Uint8Array(32).fill(9)
	Object.defineProperty(view, 'subarray', {
		value() {
			throw new Error('shadow-subarray')
		}
	})
	const node = buildPairingCompanionHelloNode({ phone: '6281234567890', code: 'ABCD1234', ephemeralPublicKey: view })
	const ephemeral = node.content[0].content.find((child) => child.tag === 'ephemeral')
	assert.ok(ephemeral)
	assert.equal(ephemeral.content.length, 32)
	assert.equal(ephemeral.content[0], 9)
})

test('HB-1004 add. 191 control: a plain view builds the same node', () => {
	const node = buildPairingCompanionHelloNode({
		phone: '6281234567890',
		code: 'ABCD1234',
		ephemeralPublicKey: new Uint8Array(32).fill(3)
	})
	const ephemeral = node.content[0].content.find((child) => child.tag === 'ephemeral')
	assert.equal(ephemeral.content[0], 3)
})
