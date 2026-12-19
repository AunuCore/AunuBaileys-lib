// fix332-fix1582 — batch 3.0.32 item 14 (HB-1004 addendum 370,
// run-3072): buildMessageProto judged the allowedMediaHosts cap
// from .length and then iterated unguarded — a length-lying
// iterator walked past the 64 cap without bound, and a throwing
// iterator/getter escaped raw. The walk now counts examined
// entries against the cap under a guard. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const build = (allowedMediaHosts) => buildMessageProto({ text: 'halo' }, { allowedMediaHosts })

test('fix1582 control: healthy hosts build, an over-cap length refuses', () => {
	assert.ok(build(['cdn.example.test', 'media.example.test']).length > 0)
	assert.throws(() => build(Array.from({ length: 65 }, (_, i) => `h${i}.example.test`)), hasCode('content/invalid-options'))
})

test('fix1582: a length-lying iterator is refused at the cap, not walked whole', () => {
	let yields = 0
	const lying = ['a.example.test']
	lying[Symbol.iterator] = function* () {
		for (let i = 0; i < 200; i += 1) {
			yields += 1
			yield `h${i}.example.test`
		}
	}
	assert.throws(() => build(lying), hasCode('content/invalid-options'))
	assert.ok(yields <= 65, `the walk stopped at the cap (yields=${yields})`)
})

test('fix1582: an endless iterator meets the cap instead of the sentinel', () => {
	let yields = 0
	const endless = ['a.example.test']
	endless[Symbol.iterator] = function* () {
		for (;;) {
			yields += 1
			if (yields > 5000) throw new Error('probe-sentinel')
			yield 'x.example.test'
		}
	}
	assert.throws(() => build(endless), hasCode('content/invalid-options'))
	assert.ok(yields <= 65, `the walk stopped at the cap (yields=${yields})`)
})

test('fix1582: a throwing element getter takes the structured verdict', () => {
	const throwing = ['a.example.test']
	Object.defineProperty(throwing, '0', { get() { throw new Error('getter-boom') } })
	assert.throws(() => build(throwing), hasCode('content/invalid-options'))
})

test('fix1582: a revoked hosts array takes the structured verdict', () => {
	const { proxy, revoke } = Proxy.revocable([], {})
	revoke()
	assert.throws(() => build(proxy), hasCode('content/invalid-options'))
})
