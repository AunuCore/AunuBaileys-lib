// fix326-b8-thenable-fulfil-throw.test.mjs — HB-676
// addendum 154 (batch 3.0.26 item 130): adoptThenable
// rejected when a thenable fulfilled and then threw — the
// catch's reject won the race against the adoption
// microtask, diverging from native Promise.resolve
// semantics (the first callback locks in; a later throw is
// discarded). Fails when the fix is neutralized
// (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { adoptThenable } from '../dist/esm/kernel/thenable.js'

test('HB-676 add.154: fulfil-then-throw fulfils, like Promise.resolve', async () => {
	const thenable = {
		then(resolve) {
			resolve(42)
			throw new Error('late throw')
		}
	}
	assert.equal(await Promise.resolve(thenable), 42)
	assert.equal(await adoptThenable(thenable), 42)
})

test('HB-676 add.154: reject-then-throw rejects with the first verdict', async () => {
	const thenable = {
		then(_resolve, reject) {
			reject(new Error('first verdict'))
			throw new Error('late throw')
		}
	}
	await assert.rejects(adoptThenable(thenable), /first verdict/)
})

test('HB-676 add.154 control: throw-before-callback still rejects', async () => {
	const thenable = {
		then() {
			throw new Error('early throw')
		}
	}
	await assert.rejects(adoptThenable(thenable), /early throw/)
})
