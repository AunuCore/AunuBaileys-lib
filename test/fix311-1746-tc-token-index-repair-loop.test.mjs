// fix311-1746 — HB-1069 addendum 22: a repair write settling
// late replayed the repair's own intent, chaining index
// writes forever while store latency exceeded the bound.
// Replayed intents are now marked and repair-born intents
// are never replay targets. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TcTokenManager } from '../dist/esm/services/chats.js'

const NOW_S = 1_800_000_000
const PEER_A = '628111@s.whatsapp.net'
const PEER_B = '628222@s.whatsapp.net'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => {
	for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r))
}
const tokenResult = (byte) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'tokens',
			attrs: {},
			content: [{ tag: 'token', attrs: { type: 'trusted_contact', t: String(NOW_S) }, content: new Uint8Array([byte, byte, byte]) }]
		}
	]
})

test('fix1746: late index settlements do not chain repairs without new writes', async () => {
	const map = new Map()
	const pendingIndexWrites = []
	let indexWrites = 0
	const store = {
		async get(key) {
			return map.get(key)
		},
		async set(key, value) {
			if (key !== 'tctoken:__index') {
				map.set(key, value)
				return
			}

			indexWrites += 1
			await new Promise((resolve) => pendingIndexWrites.push(() => {
				map.set(key, value)
				resolve()
			}))
		}
	}
	const manager = new TcTokenManager({ store, now: () => NOW_S * 1000, storeTimeoutMs: 10 })
	const settle = async (promise) => {
		try {
			return await promise
		} catch {
			return undefined
		}
	}

	await settle(manager.storeTcTokenFromResult(tokenResult(1), PEER_A))
	await settle(manager.storeTcTokenFromResult(tokenResult(2), PEER_B))
	assert.equal(indexWrites, 2, 'two external index writes are gated')
	// Release every gated write as it appears; a repair chain
	// would keep minting the next gated write on its own.
	for (let round = 0; round < 8 && pendingIndexWrites.length > 0; round += 1) {
		pendingIndexWrites.shift()()
		await flush()
		await sleep(5)
		await flush()
	}

	assert.equal(pendingIndexWrites.length, 0, 'no repair write is still being minted')
	assert.ok(indexWrites <= 3, `index writes stop after one repair (saw ${indexWrites})`)
	const index = JSON.parse(map.get('tctoken:__index'))
	assert.ok(index.includes(PEER_A), 'first peer stays indexed')
	assert.ok(index.includes(PEER_B), 'second peer stays indexed')
})
