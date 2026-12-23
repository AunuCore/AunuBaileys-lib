// fix1986 (HB-1015 addendum 86): hostSetCreds judged only
// a false/null setCreds ack — a host answering any other
// primitive or an array without storing issued the pairing
// code over credentials that never took the provisional
// set. Every primitive/array ack now takes the same
// pairing-host-failed path; void/object acks stay lawful.
// Fully offline.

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
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				if (ack === undefined) {
					current = creds
					return undefined
				}
				if (typeof ack === 'object' && ack !== null && !Array.isArray(ack)) current = creds
				return ack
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

for (const ack of REFUSED_ACKS) {
	test(`fix1986: a setCreds ack of ${ackName(ack)} refuses pairing-host-failed with no code`, async () => {
		const { manager, queries } = makeHarness(ack)
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-host-failed')
		assert.equal(manager.pendingCode, undefined, 'no pending pairing over refused host credentials')
		assert.equal(queries(), 0, 'the pairing query never runs')
		await manager.dispose()
	})
}

for (const ack of [undefined, {}]) {
	test(`fix1986 control: a storing setCreds with a ${ack === undefined ? 'void' : 'object'} ack issues the code`, async () => {
		const { manager, current } = makeHarness(ack)
		const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(code.length, 8)
		assert.ok(current().pairingCode, 'the provisional pairing code landed on the host credentials')
		await manager.dispose()
	})
}
