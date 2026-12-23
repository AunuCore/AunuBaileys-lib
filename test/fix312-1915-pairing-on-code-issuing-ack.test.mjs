// fix1915 (HB-676 addendum 189): hostOnCodeIssuing discarded the
// gate ack, so a host answering false/null issued the pairing
// code with no reissue-budget charge. A false/null ack now
// refuses pairing-host-failed with rollback and no query; a void
// ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')

const makeHarness = (gateAck) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let queries = 0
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
			saveCreds: async () => {},
			isRegistered: () => false,
			onCodeIssuing: () => gateAck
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
	return { manager, queries: () => queries, current: () => current }
}

for (const ack of [false, null]) {
	test(`fix1915: an onCodeIssuing ack of ${String(ack)} refuses pairing-host-failed, no query`, async () => {
		const { manager, queries, current } = makeHarness(ack)
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-host-failed')
		assert.equal(queries(), 0, 'the companion-hello never departs')
		assert.equal(manager.pendingCode, undefined)
		assert.equal(current().pairingCode, undefined, 'the provisional set rolled back')
		await manager.dispose()
	})
}

test('fix1915 control: a void gate ack still issues the code', async () => {
	const { manager, queries } = makeHarness(undefined)
	const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code.length, 8)
	assert.equal(queries(), 1)
	await manager.dispose()
})
