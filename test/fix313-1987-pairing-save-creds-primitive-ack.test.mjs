// fix1987 (HB-1015 addendum 87): saveCredsBounded judged
// only a false/null saveCreds ack — a host store answering
// any other primitive or an array without writing issued
// the pairing code over an empty store. Every
// primitive/array ack now takes the same creds-save-failed
// path; void/object acks stay lawful. Fully offline.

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
				current = creds
			},
			saveCreds: async () => {
				if (ack === undefined || (typeof ack === 'object' && ack !== null && !Array.isArray(ack))) stored += 1
				return ack
			},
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
	test(`fix1987: a saveCreds ack of ${ackName(ack)} refuses creds-save-failed with no code`, async () => {
		const { manager, stored } = makeHarness(ack)
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/creds-save-failed')
		assert.equal(manager.pendingCode, undefined, 'no pending pairing over an unwritten store')
		assert.equal(stored(), 0, 'nothing was ever written')
		await manager.dispose()
	})
}

for (const ack of [undefined, {}]) {
	test(`fix1987 control: a writing saveCreds with a ${ack === undefined ? 'void' : 'object'} ack issues the code`, async () => {
		const { manager, stored } = makeHarness(ack)
		const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(code.length, 8)
		assert.ok(stored() >= 1, 'the provisional set was persisted')
		await manager.dispose()
	})
}
