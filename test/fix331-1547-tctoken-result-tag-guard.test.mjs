// fix331-1547 — HB-1069 addendum 16: issueTcToken read
// result.tag raw, so a query answer whose tag getter
// throws escaped as a raw Error instead of the
// structured invalid-response verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const PEER = '628111@s.whatsapp.net'
const NOW_MS = 1_700_000_000_000

const hasCode = (code) => (err) => err && err.code === code

test('fix1547: a throwing tag getter on the issuance answer takes the structured verdict', async () => {
	const evil = {}
	Object.defineProperty(evil, 'tag', {
		get() {
			throw new Error('boom-tag')
		}
	})
	const manager = new TcTokenManager({
		store: { get: async () => undefined, set: async () => {} },
		now: () => NOW_MS,
		query: async () => evil
	})
	await assert.rejects(manager.issueTcTokenIfNeeded(PEER), hasCode('service/invalid-response'))
})

test('fix1547 control: a non-iq answer keeps the same structured verdict', async () => {
	const manager = new TcTokenManager({
		store: { get: async () => undefined, set: async () => {} },
		now: () => NOW_MS,
		query: async () => 42
	})
	await assert.rejects(manager.issueTcTokenIfNeeded(PEER), hasCode('service/invalid-response'))
})
