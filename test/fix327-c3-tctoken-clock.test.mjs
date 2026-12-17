// fix327-c3-tctoken-clock — batch 3.0.27 item 9
// (HB-1004 addendum 320): the TcTokenManager clock port
// was read without a guard — a throwing clock escaped
// raw without a code, a negative reading departed as
// the wire t, and the unstoreable answer made every
// call re-issue. An unusable reading (throwing,
// non-finite, or outside the timestamp domain) now
// falls back to the wall clock, like the documented
// non-finite case. Trials fail without the fix.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const PEER = '628111@s.whatsapp.net'
const WALL_CEILING_SECONDS = 4_102_444_800

class FakeStore {
	constructor() {
		this.entries = new Map()
	}

	async get(key) {
		return this.entries.get(key)
	}

	async set(key, value) {
		this.entries.set(key, value)
	}
}

const issuanceResult = (t) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(t), jid: PEER }, new Uint8Array([1, 2, 3]))])])

const makeManager = (now) => {
	const store = new FakeStore()
	const queries = []
	const manager = new TcTokenManager({
		store,
		now,
		query: async (stanza) => {
			queries.push(stanza)
			return issuanceResult(stanza.content[0].content[0].attrs.t)
		}
	})
	return { store, queries, manager }
}

const wireT = (queries) => queries[0].content[0].content[0].attrs.t

const assertSaneIssuance = async ({ queries, manager }) => {
	const issued = await manager.issueTcTokenIfNeeded(PEER)
	assert.equal(issued, true, 'issuance stores under the fallback clock')
	assert.equal(queries.length, 1)
	const t = Number(wireT(queries))
	assert.ok(Number.isSafeInteger(t) && t > 0 && t <= WALL_CEILING_SECONDS, `wire t must be a domain timestamp, saw ${wireT(queries)}`)
	const again = await manager.issueTcTokenIfNeeded(PEER)
	assert.equal(again, false, 'the stored token is current-bucket; no repeated issuance')
	assert.equal(queries.length, 1)
}

test('item 9: a throwing clock falls back instead of escaping raw', async () => {
	await assertSaneIssuance(
		makeManager(() => {
			throw new Error('clock boom')
		})
	)
})

test('item 9: a negative clock never reaches the wire', async () => {
	await assertSaneIssuance(makeManager(() => -5000))
})

test('item 9: an out-of-domain clock never reaches the wire', async () => {
	await assertSaneIssuance(makeManager(() => 1e20))
})

test('item 9: storeTcTokenFromResult survives a throwing clock', async () => {
	const store = new FakeStore()
	const manager = new TcTokenManager({
		store,
		now: () => {
			throw new Error('clock boom')
		}
	})
	const wallSeconds = Math.floor(Date.now() / 1000)
	const stored = await manager.storeTcTokenFromResult(issuanceResult(wallSeconds), PEER)
	assert.equal(stored, true)
})

test('item 9 control: a sane clock issues with its own t', async () => {
	const { queries, manager } = makeManager(() => 1_700_000_000_000)
	assert.equal(await manager.issueTcTokenIfNeeded(PEER), true)
	assert.equal(wireT(queries), '1700000000')
})
