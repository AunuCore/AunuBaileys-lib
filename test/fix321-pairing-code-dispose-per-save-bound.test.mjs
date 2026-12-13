// fix321-pairing-code-dispose-per-save-bound.test.mjs — HB-948 add. 5.
// PairingCodeManager.dispose raced ALL in-flight saves against one
// total bound: serialized saves that each settle inside their own
// budget still escaped dispose and landed over a successor.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const KEY32 = Buffer.alloc(32, 7).toString('base64')
const KEY32B = Buffer.alloc(32, 9).toString('base64')
const REF = Buffer.from('ref-test-01', 'utf8')

const baseCreds = () =>
	normalizeCredentials({
		identityKey: { public: KEY32, private: KEY32 },
		noiseKey: { public: KEY32B, private: KEY32B },
		registrationId: 42
	})

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

test('HB-948 add. 5: dispose waits per save, not against one total bound', async () => {
	// The manager's save-race timers are unref'd by design and the
	// gates below are bare promises, so without a ref'd handle the
	// event loop can drain mid-test and the runner cancels it
	// (observed in CI). Keep one interval alive for the test.
	const keepAlive = setInterval(() => {}, 50)
	try {
		await runDisposePerSave()
	} finally {
		clearInterval(keepAlive)
	}
})

const runDisposePerSave = async () => {
	let current = baseCreds()
	const landed = []
	let saveCalls = 0
	let releaseFirst
	let releaseSecond
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	const secondGate = new Promise((resolve) => {
		releaseSecond = resolve
	})
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				saveCalls += 1
				if (saveCalls === 1) {
					await firstGate
				}
				if (saveCalls === 2) {
					await secondGate
				}
				landed.push(creds)
			},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		saveTimeoutMs: 400
	})
	// Provisional save 1 parks past its race; the rollback save 2
	// parks behind it. The request fails while both writes live.
	await assert.rejects(
		() => manager.requestPairingCode('6281234567890'),
		(err) => err && err.code === 'session/creds-save-failed'
	)
	assert.equal(saveCalls, 2)
	assert.equal(landed.length, 0)

	let disposeResolved = false
	const disposing = manager.dispose().then(() => {
		disposeResolved = true
	})
	// Save 1 settles early in the dispose window; save 2 settles
	// inside its own 400 ms budget but past one total bound.
	setTimeout(releaseFirst, 100)
	setTimeout(releaseSecond, 470)
	await sleep(430)
	assert.equal(disposeResolved, false, 'dispose must still be waiting for the second save')
	await disposing
	assert.equal(disposeResolved, true)
	assert.ok(landed.length >= 2, 'both saves landed before dispose returned')

	// The successor writes only after dispose returned.
	const successor = baseCreds()
	successor.registrationId = 3333
	landed.push(successor)
	await sleep(600)
	assert.equal(landed.at(-1).registrationId, 3333, 'no predecessor save may land over the successor')
}
