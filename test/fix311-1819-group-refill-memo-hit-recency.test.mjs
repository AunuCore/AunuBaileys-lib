// fix311-1819 — HB-1090 addendum 7: groupRefillRefusals
// hits did not refresh recency, so filler envelopes evicted
// a hot memo entry and the repeat paid the chain fill again.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const require = createRequire(new URL('../dist/esm/', import.meta.url))
const libsignal = require('libsignal')

let macs = 0
const originalMac = libsignal.crypto.calculateMAC
libsignal.crypto.calculateMAC = (...args) => {
	macs += 1
	return originalMac(...args)
}

const enc = new TextEncoder()
const GROUP = '120363000000000000@g.us'
const S_ID = '6284002'
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

test('hot group refill memo survives filler eviction', async () => {
	try {
		const senderStore = new InMemorySignalStore()
		const sender = new EngineSignalProvider(senderStore)
		const receiver = new EngineSignalProvider(new InMemorySignalStore())
		const created = await sender.createGroupSession(GROUP)
		await receiver.processGroupDistribution(GROUP, S_ID, created.distributionMessage)
		const first = await sender.encryptForGroup(GROUP, enc.encode('first'))
		await receiver.decryptFromGroup(GROUP, S_ID, first)

		const ownState = await senderStore.loadSenderKeyState(`own:${GROUP}`)
		const forge = (fill) => {
			const header = Buffer.alloc(8)
			header.writeUInt32BE(created.keyId, 0)
			header.writeUInt32BE(1001, 4)
			const garbage = Buffer.alloc(48, fill)
			const signature = libsignal.curve.calculateSignature(
				Buffer.from(ownState.signingPrivateKey),
				Buffer.concat([header, garbage])
			)
			return enc.encode(
				JSON.stringify({
					v: 1,
					keyId: created.keyId,
					iteration: 1001,
					ciphertext: garbage.toString('base64'),
					signature: Buffer.from(signature).toString('base64')
				})
			)
		}
		const attempt = async (body) => {
			macs = 0
			let code = 'ok'
			try {
				await receiver.decryptFromGroup(GROUP, S_ID, body)
			} catch (err) {
				code = codeOf(err)
			}
			return { code, macs }
		}

		const hot = forge(7)
		const firstTry = await attempt(hot)
		assert.equal(firstTry.code, 'signal/invalid-ciphertext')
		assert.ok(firstTry.macs >= 2000, `first forged envelope pays the fill (macs=${firstTry.macs})`)

		for (let i = 0; i < 511; i += 1) receiver.groupRefillRefusals.set(`filler-${i}`, true)
		const hit = await attempt(hot)
		assert.equal(hit.macs, 0, 'hot repeat answers from the memo')

		// One more distinct forged envelope inserts past the
		// 512 cap and evicts the oldest entry.
		await attempt(forge(8))

		const after = await attempt(hot)
		assert.equal(after.code, 'signal/invalid-ciphertext')
		assert.equal(after.macs, 0, 'hot memo entry survived filler eviction')
	} finally {
		libsignal.crypto.calculateMAC = originalMac
	}
})
