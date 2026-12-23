// fix2008 (HB-676 addendum 219): the companion-finish
// flight judged only a false/null sendNode ack — a port
// answering any other primitive or an array without
// sending read as a landed finish with no recorded error.
// Every primitive/array ack now records the same
// pairing-finish-send-failed error; void/object acks stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const REFUSED_ACKS = [false, null, 0, '', 'ERR', true, Number.NaN, [], Symbol('ack'), () => {}]
const ackName = (ack) => typeof ack === 'symbol' ? 'symbol' : typeof ack === 'function' ? 'function' : Array.isArray(ack) ? 'array' : String(ack)

const makeHarness = (ack) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let queries = 0
	let stored = 0
	let sends = 0
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => {
				queries += 1
				return {
					tag: 'iq',
					attrs: { type: 'result' },
					content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
				}
			},
			sendNode: () => {
				sends += 1
				return ack
			}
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
	return { manager, queries: () => queries, current: () => current, stored: () => stored, sends: () => sends }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const primaryHello = () => ({
	tag: 'notification',
	attrs: {},
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'primary_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

for (const ack of REFUSED_ACKS) {
	test(`fix2008: a finish sendNode ack of ${ackName(ack)} records pairing-finish-send-failed`, async () => {
		const { manager, sends } = makeHarness(ack)
		await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
		await sleep(30)
		assert.equal(sends(), 1)
		assert.equal(manager.companionFinishAttempts, 1)
		assert.match(manager.lastCompanionFinishError ?? '', /refused the companion finish node/, 'the refused finish is recorded, not read as landed')
		await manager.dispose()
	})
}

for (const ack of [undefined, {}]) {
	test(`fix2008 control: a ${ack === undefined ? 'void' : 'object'} finish ack lands with no recorded error`, async () => {
		const { manager, sends } = makeHarness(ack)
		await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
		await sleep(30)
		assert.equal(sends(), 1)
		assert.equal(manager.lastCompanionFinishError, undefined)
		await manager.dispose()
	})
}
