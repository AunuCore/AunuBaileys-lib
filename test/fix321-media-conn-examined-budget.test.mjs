// fix321-media-conn-examined-budget.test.mjs — batch 3.0.21
// item 30 (HB-982 addendum 101): the refreshMediaConn
// examined budget counted only children whose tag matched
// (media_conn / host), so a result padded with tens of
// thousands of non-matching children was walked whole before
// the valid candidate was found — the stated scan bound did
// not bind this path. Trials fail without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { MediaService } from '../dist/esm/services/media.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

const hostNode = (hostname) => ({ tag: 'host', attrs: { hostname } })
const connNode = (children) => ({ tag: 'media_conn', attrs: { auth: 'AUTH1', ttl: '3600' }, content: children })
const filler = (n, tag = 'noise') => Array.from({ length: n }, () => ({ tag, attrs: {} }))

const mkMedia = (result) => {
	const port = { query: async () => result }
	return new MediaService(port, undefined, { fetch: async () => { throw new Error('unused') }, timeoutMs: 5000 })
}

const resultOf = (children) => ({ tag: 'iq', attrs: { type: 'result' }, content: children })

// The examined budget is 8192 children per scan (MAX_MEDIA_HOST_EXAMINE).
const OVER_BUDGET = 9000

test('item 30: non-media_conn children spend the candidate examined budget', async () => {
	const svc = mkMedia(resultOf([...filler(OVER_BUDGET), connNode([hostNode('mmg.whatsapp.net')])]))
	await assert.rejects(() => svc.refreshMediaConn(true), hasCode('service/invalid-response'))
})

test('item 30: non-host children spend the host examined budget', async () => {
	const svc = mkMedia(resultOf([connNode([...filler(OVER_BUDGET, 'noise'), hostNode('mmg.whatsapp.net')])]))
	await assert.rejects(() => svc.refreshMediaConn(true), hasCode('service/invalid-response'))
})

test('item 30 controls: candidates inside the budget still refresh', async () => {
	const svc = mkMedia(resultOf([...filler(100), connNode([...filler(100, 'noise'), hostNode('mmg.whatsapp.net')])]))
	const info = await svc.refreshMediaConn(true)
	assert.equal(info.auth, 'AUTH1')
	assert.deepEqual(info.hosts.map((h) => h.hostname), ['mmg.whatsapp.net'])

	// A valid candidate after a malformed one inside the budget still wins.
	const svc2 = mkMedia(resultOf([
		{ tag: 'media_conn', attrs: {}, content: [] },
		connNode([hostNode('mmg.whatsapp.net')])
	]))
	const info2 = await svc2.refreshMediaConn(true)
	assert.equal(info2.auth, 'AUTH1')
})
