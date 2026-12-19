// fix332-fix1611 — batch 3.0.32 item 43 (HB-948 addendum 11,
// run-3073): PairingCodeManager.dispose() joined the cancel,
// reset-rollback, request, expiry and save drains but never the
// companion-finish flight — a finish send already on the wire
// settled after dispose() resolved, so the companion_finish
// node landed after teardown was declared complete. Dispose now
// joins the captured finish flight before the save drain.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const baseCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
}

const helloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

const primaryHello = () => ({
	tag: 'notification',
	attrs: {},
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'primary_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

const makeHarness = (sendNode) => {
	let current = baseCreds()
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => helloResponse(),
			sendNode
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {},
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		now: () => 1_000_000,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return { manager }
}

test('fix1611: dispose joins a companion-finish flight whose send is in flight', async () => {
	let releaseSend
	let sendStarted = false
	const sendGate = new Promise((resolve) => {
		releaseSend = resolve
	})
	const { manager } = makeHarness(() => {
		sendStarted = true
		return sendGate
	})
	await manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(manager.handleLinkCodeNotification(primaryHello()), true, 'the finish flight starts')
	await sleep(10)
	assert.equal(sendStarted, true, 'the finish send is on the wire')

	let disposeResolved = false
	const disposing = manager.dispose().then(() => {
		disposeResolved = true
	})
	await sleep(30)
	assert.equal(disposeResolved, false, 'dispose does not resolve ahead of the finish flight')
	releaseSend()
	await disposing
	assert.equal(disposeResolved, true, 'dispose resolves once the flight settles')
})

test('fix1611: dispose with no finish flight still resolves promptly', async () => {
	const { manager } = makeHarness(() => {})
	await manager.requestPairingCode('6281234567890', 'ABCD2345')
	await manager.dispose()
})
