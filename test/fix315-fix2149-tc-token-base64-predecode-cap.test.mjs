// fix2149 (HB-982 addendum 254): the tc-token string branch
// decoded a base64 string of any size whole before the
// 8192-byte cap judged it, while the byte branch capped
// before copying. The encoded length now caps before the
// decode, with the same stored=false verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000
const PEER = '628111@s.whatsapp.net'
const MAX_ENCODED = Math.ceil(8192 / 3) * 4
const result = (content) =>
	node('iq', { type: 'result' }, [node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S - 100) }, content)])])

const makeManager = () => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => {
			entries.set(key, value)
			return undefined
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_MS, query: async () => result(new Uint8Array([1])) })
	return { manager, entries }
}

const withAtobSpy = async (run) => {
	const realAtob = globalThis.atob
	const seenLengths = []
	globalThis.atob = (value) => {
		seenLengths.push(value.length)
		return realAtob(value)
	}
	try {
		return { outcome: await run(), seenLengths }
	} finally {
		globalThis.atob = realAtob
	}
}

test('fix2149: a host-sized base64 string is refused before any decode', async () => {
	const { manager, entries } = makeManager()
	const huge = 'A'.repeat(24_000_000)
	const { outcome, seenLengths } = await withAtobSpy(() => manager.storeTcTokenFromResult(result(huge), PEER))
	assert.equal(outcome, false)
	assert.equal(entries.size, 0)
	assert.ok(seenLengths.every((length) => length <= MAX_ENCODED), `atob saw lengths ${seenLengths}`)
})

test('fix2149: a string just past the encoded cap is refused before decode too', async () => {
	const { manager, entries } = makeManager()
	const overCap = 'A'.repeat(MAX_ENCODED + 4)
	const { outcome, seenLengths } = await withAtobSpy(() => manager.storeTcTokenFromResult(result(overCap), PEER))
	assert.equal(outcome, false)
	assert.equal(entries.size, 0)
	assert.ok(seenLengths.every((length) => length <= MAX_ENCODED), `atob saw lengths ${seenLengths}`)
})

test('fix2149 contrast: over-cap token bytes still refuse', async () => {
	const { manager, entries } = makeManager()
	assert.equal(await manager.storeTcTokenFromResult(result(new Uint8Array(8193)), PEER), false)
	assert.equal(entries.size, 0)
})

test('fix2149 control: a small base64 token stores and reads back', async () => {
	const { manager } = makeManager()
	const encoded = Buffer.from(new Uint8Array(16).fill(3)).toString('base64')
	assert.equal(await manager.storeTcTokenFromResult(result(encoded), PEER), true)
	const read = await manager.readTcToken(PEER)
	assert.equal(read.token.length, 16)
})

test('fix2149 control: a cap-sized token at the encoded cap stores', async () => {
	const { manager } = makeManager()
	const encoded = Buffer.from(new Uint8Array(8192).fill(4)).toString('base64')
	assert.equal(encoded.length, MAX_ENCODED)
	assert.equal(await manager.storeTcTokenFromResult(result(encoded), PEER), true)
	const read = await manager.readTcToken(PEER)
	assert.equal(read.token.length, 8192)
})
