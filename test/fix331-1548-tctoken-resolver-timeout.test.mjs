// fix331-1548 — HB-1069 addendum 17: the tc-token
// resolver awaits carried no bound, so a host resolver
// that never settles hung readTcToken (and the send-path
// attach behind it) and issuance forever.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const PEER = '628111@s.whatsapp.net'
const NOW_MS = 1_700_000_000_000
const NOW_S = 1_700_000_000

const settle = (promise, ms) =>
	Promise.race([
		Promise.resolve(promise).then(
			(value) => ({ state: 'resolved', value }),
			(error) => ({ state: 'rejected', error })
		),
		new Promise((resolve) => setTimeout(() => resolve({ state: 'pending' }), ms))
	])

test('fix1548: a hanging storage resolver falls back to the JID within its bound', async () => {
	const manager = new TcTokenManager({
		store: { get: async () => undefined, set: async () => {} },
		now: () => NOW_MS,
		resolverTimeoutMs: 40,
		resolveStorageJid: () => new Promise(() => {}),
		query: async () => node('iq', { type: 'result' }, [])
	})
	const read = await settle(manager.readTcToken(PEER), 1000)
	assert.equal(read.state, 'resolved', 'the read settles instead of hanging on the resolver')
	assert.equal(read.value, undefined)
})

test('fix1548: a hanging issuance resolver does not wedge issuance', async () => {
	let queries = 0
	const manager = new TcTokenManager({
		store: { get: async () => undefined, set: async () => {} },
		now: () => NOW_MS,
		resolverTimeoutMs: 40,
		resolveIssuanceJid: () => new Promise(() => {}),
		query: async () => {
			queries += 1
			return node('iq', { type: 'result' }, [
				node('tokens', {}, [node('token', { type: 'trusted_contact', t: String(NOW_S) }, new Uint8Array([1]))])
			])
		}
	})
	const issued = await settle(manager.issueTcTokenIfNeeded(PEER), 1500)
	assert.equal(issued.state, 'resolved')
	assert.equal(issued.value, true, 'issuance proceeds with the canonical JID after the resolver bound')
	assert.equal(queries, 1)
})

test('fix1548 control: a settling resolver still resolves normally', async () => {
	const manager = new TcTokenManager({
		store: { get: async () => undefined, set: async () => {} },
		now: () => NOW_MS,
		resolverTimeoutMs: 40,
		resolveStorageJid: async (jid) => jid,
		query: async () => node('iq', { type: 'result' }, [])
	})
	const read = await settle(manager.readTcToken(PEER), 1000)
	assert.equal(read.state, 'resolved')
	assert.equal(read.value, undefined)
})
