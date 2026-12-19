// fix1530 — HB-1004 addendum 355: requestPairingCode
// armed the expiry timer before the pending record
// existed, so a setTimer that synchronously disposed
// or cancelled the manager saw no pending record to
// retire — the request then born a pending pairing
// into the disposed manager, whose timer later fired
// a repair save from beyond disposal. The request now
// re-judges closed/cancelled after the arm and rolls
// back.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, MemoryCredsStore, normalizeCredentials, PairingCodeManager } from '../dist/esm/kernel/session/index.js'

const pair = () => {
	const kp = generateX25519KeyPair()
	return { public: kp.publicKey.toString('base64'), private: kp.privateKey.toString('base64') }
}
const baseCreds = () => normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: 42 })
const REF = Buffer.from('ref-test-01', 'utf8')
const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const makeHarness = (onArm) => {
	const store = new MemoryCredsStore()
	let current = baseCreds()
	const timers = new Map()
	let timerSeq = 0
	const saves = []
	let manager
	manager = new PairingCodeManager({
		port: { query: async () => helloResponse(), sendNode: () => {} },
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				saves.push(creds.pairingCode !== undefined ? 'provisional' : 'snapshot')
				await store.save(creds)
			},
			isRegistered: () => false
		},
		timeoutMs: 60000,
		now: () => 1000000,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			// Batch 3.0.32 integration (HB-721 addendum 12):
			// the expiry arm carries the ref window's
			// remaining time (60000 minus the save's elapsed
			// milliseconds), not exactly 60000 — the long
			// arm is the expiry; the save timers are 10000.
			if (onArm && ms > 30000) onArm(manager)
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return { manager, timers, saves }
}
const fireAll = async (h) => {
	for (const [id, entry] of [...h.timers]) {
		h.timers.delete(id)
		entry.fn()
	}

	await sleep(30)
}

test('control: plain request arms a pending pairing', async () => {
	const h = makeHarness(undefined)
	const code = await h.manager.requestPairingCode('628123456789')
	assert.equal(code.length, 8)
	assert.equal(h.manager.hasPendingPairing, true)
	await h.manager.dispose()
	assert.equal(h.manager.hasPendingPairing, false)
})

test('setTimer disposing synchronously leaves no pending pairing behind', async () => {
	let disposePromise
	const h = makeHarness((manager) => {
		disposePromise = manager.dispose()
	})
	await assert.rejects(
		() => h.manager.requestPairingCode('628123456789'),
		(err) => err?.code === 'session/client-closed'
	)
	await disposePromise
	assert.equal(h.manager.hasPendingPairing, false)
	const savesBeforeFire = h.saves.length
	await fireAll(h)
	assert.equal(h.saves.length, savesBeforeFire)
})

test('setTimer cancelling synchronously leaves no pending pairing behind', async () => {
	let cancelPromise
	const h = makeHarness((manager) => {
		cancelPromise = manager.cancelPairingCode()
	})
	await assert.rejects(
		() => h.manager.requestPairingCode('628123456789'),
		(err) => err?.code === 'session/pairing-cancelled'
	)
	await cancelPromise
	assert.equal(h.manager.hasPendingPairing, false)
	const savesBeforeFire = h.saves.length
	await fireAll(h)
	assert.equal(h.saves.length, savesBeforeFire)
	await h.manager.dispose()
})
