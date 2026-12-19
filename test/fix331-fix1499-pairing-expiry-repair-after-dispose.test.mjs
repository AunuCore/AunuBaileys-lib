// fix1499 — HB-1004 addendum 354: dispose() drained
// only the queued persist saves, so an expiry rollback
// still in flight at disposal completed afterwards and
// its repair save landed after dispose() had resolved —
// a write from a manager its host believed torn down.
// dispose() now joins the expiry's in-flight repair.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, normalizeCredentials, PairingCodeManager } from '../dist/esm/kernel/session/index.js'

const pair = () => {
	const kp = generateX25519KeyPair()
	return { public: kp.publicKey.toString('base64'), private: kp.privateKey.toString('base64') }
}
const baseCreds = () => normalizeCredentials({ identityKey: pair(), noiseKey: pair(), registrationId: 42 })
const flush = async (n = 30) => {
	for (let i = 0; i < n; i += 1) await Promise.resolve()
}

test('dispose joins the in-flight expiry repair before resolving', async () => {
	const helloOk = () => ({
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF331') }] }]
	})
	let current = baseCreds()
	const saves = []
	let disposeDone = false
	let saveSeq = 0
	const deferred = []
	const host = {
		getCreds: () => current,
		setCreds: (c) => {
			current = c
		},
		saveCreds: (creds) => {
			saveSeq += 1
			const seq = saveSeq
			saves.push({ seq, me: creds?.me?.id ?? '-', pairingCode: creds?.pairingCode ?? '-', disposeDoneAtCall: disposeDone })
			if (seq === 1) return Promise.resolve()
			return new Promise((resolve) => {
				deferred.push({ seq, resolve })
			})
		},
		isRegistered: () => current?.me !== undefined && current?.pairingCode === undefined
	}
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: { query: async () => helloOk(), sendNode: () => {} },
		host,
		timeoutMs: 60000,
		saveTimeoutMs: 60000,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	const code = await manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(code, 'ABCD1234')
	// Fire the expiry timer; the rollback save parks.
	// Batch 3.0.32 integration (HB-721 addendum 12): the
	// expiry arms with the time REMAINING in the ref
	// window, so its ms is 60000 minus the save's elapsed
	// time — find the one long timer left standing (the
	// save timers clear as their saves settle) instead of
	// an exact 60000.
	const expiryTimer = [...timers.values()].find((t) => t.ms > 30000 && t.ms <= 60000)
	assert.ok(expiryTimer, 'the expiry timer is armed')
	expiryTimer.fn()
	await flush()
	// Registration intervenes: live creds become registered.
	const registered = baseCreds()
	registered.me = { id: '628123456789@s.whatsapp.net' }
	current = registered
	const disposePromise = manager.dispose().then(() => {
		disposeDone = true
	})
	await flush()
	assert.equal(disposeDone, false)
	// Release the rollback save; the repair save follows.
	for (const d of deferred.splice(0)) d.resolve()
	await flush(60)
	assert.equal(disposeDone, false)
	for (const d of deferred.splice(0)) d.resolve()
	await flush(60)
	await disposePromise
	assert.equal(disposeDone, true)
	// No save was issued after dispose() resolved.
	assert.equal(saves.every((s) => !s.disposeDoneAtCall), true)
	assert.equal(saves.length, 3)
	assert.equal(saves[2].me, '628123456789@s.whatsapp.net')
})
