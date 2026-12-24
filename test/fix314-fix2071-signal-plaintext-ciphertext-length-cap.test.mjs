// fix2071 (HB-982 addendum 239): signal plaintext/ciphertext
// validators copied any length whole — a 5 MiB plaintext
// ratchet-persisted past the send frame and a giant decrypt
// body was copied and parsed before any verdict. Caps now
// bite before the copy. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const FIVE_MIB = 5 * 1024 * 1024

test('fix2071: over-cap plaintext refuses on peer and group encrypt', async () => {
	const provider = new EngineSignalProvider()
	await assert.rejects(
		provider.encryptForPeer('628222', new Uint8Array(FIVE_MIB)),
		(err) => err.code === 'signal/invalid-argument'
	)
	await assert.rejects(
		provider.encryptForGroup('120363000@g.us', new Uint8Array(FIVE_MIB)),
		(err) => err.code === 'signal/invalid-argument'
	)
})

test('fix2071: over-cap ciphertext body refuses on peer and group decrypt', async () => {
	const provider = new EngineSignalProvider()
	await assert.rejects(
		provider.decryptFromPeer('628222', 'msg', new Uint8Array(FIVE_MIB)),
		(err) => err.code === 'signal/invalid-ciphertext'
	)
	await assert.rejects(
		provider.decryptFromGroup('120363000@g.us', '628222', new Uint8Array(FIVE_MIB)),
		(err) => err.code === 'signal/invalid-ciphertext'
	)
})

test('fix2071 control: plaintext at the 2 MiB ceiling passes the cap (fails later, no session)', async () => {
	const provider = new EngineSignalProvider()
	await assert.rejects(
		provider.encryptForPeer('628222', new Uint8Array(2_097_152)),
		(err) => err.code === 'signal/no-session'
	)
})
