// fix2102 (HB-1015 addendum 106): a setCreds/saveCreds result
// record carrying acknowledged:false or a non-empty error
// field read as stored, issuing a pairing code over
// provisional credentials that never landed. It now refuses
// like false/null; void and lawful record acks stay lawful.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const DEFINITIVE = [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'disk full' }],
	['acknowledged-true-with-error', { acknowledged: true, error: { code: 1 } }]
]
const LAWFUL = [undefined, {}, { acknowledged: true }, { acknowledged: true, error: null }, { error: '' }, Object.defineProperty({}, 'acknowledged', { get() { throw new Error('boom') } })]

const makeHarness = ({ setAck, saveAck }) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let queries = 0
	let stored = 0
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
				if (setAck === undefined) current = creds
				return setAck
			},
			saveCreds: async () => {
				if (saveAck === undefined) stored += 1
				return saveAck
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
	return { manager, queries: () => queries, stored: () => stored }
}

for (const [label, ack] of DEFINITIVE) {
	test(`fix2102: a setCreds ${label} record refuses pairing-host-failed, no query`, async () => {
		const { manager, queries } = makeHarness({ setAck: ack, saveAck: undefined })
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-host-failed')
		assert.equal(manager.pendingCode, undefined)
		assert.equal(queries(), 0, 'the pairing query never runs')
		await manager.dispose()
	})

	test(`fix2102: a saveCreds ${label} record refuses creds-save-failed, nothing stored`, async () => {
		const { manager, stored } = makeHarness({ setAck: undefined, saveAck: ack })
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/creds-save-failed')
		assert.equal(manager.pendingCode, undefined)
		assert.equal(stored(), 0)
		await manager.dispose()
	})
}

for (const ack of LAWFUL) {
	test(`fix2102 control: a lawful saveCreds ack (${JSON.stringify(ack)}) issues the code`, async () => {
		// The harness counts a store only on the void leg; a
		// lawful record ack must still issue, never refuse.
		const { manager } = makeHarness({ setAck: undefined, saveAck: ack })
		const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(code.length, 8)
		await manager.dispose()
	})
}
