// fix2512 (HB-945 addendum 8): a host answering
// isRegistered() with a record { registered: true }
// carrying a definitive refusal field was read as
// not-registered (the === true check alone) and a pairing
// code issued over it. The answer now takes the definitive
// judgement and refuses session/pairing-host-failed; a
// literal true keeps the pairing-conflict verdict. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')

const resultNode = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'companion_hello' },
			content: [{ tag: 'ref', attrs: {}, content: REF }]
		}
	]
})

const makeHarness = (isRegisteredAnswer) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => resultNode(),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {},
			isRegistered: () => isRegisteredAnswer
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

const FIELDS = [
	['error', 'read failed'],
	['errors', [{ message: 'read failed' }]],
	['acknowledged', false]
]

test('fix2512 control: a literal false answer still issues the code', async () => {
	const { manager } = makeHarness(false)
	try {
		const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
		assert.equal(code.length, 8)
	} finally {
		await manager.dispose()
	}
})

test('fix2512 control: a literal true answer keeps pairing-conflict', async () => {
	const { manager } = makeHarness(true)
	try {
		await assert.rejects(manager.requestPairingCode('6281234567890', 'ABCD2345'), (err) => err.code === 'session/pairing-conflict')
		assert.equal(manager.pendingCode, undefined)
	} finally {
		await manager.dispose()
	}
})

for (const [field, value] of FIELDS) {
	test(`fix2512: a registered record with definitive ${field} refuses pairing-host-failed`, async () => {
		const { manager } = makeHarness({ registered: true, [field]: value })
		try {
			await assert.rejects(
				manager.requestPairingCode('6281234567890', 'ABCD2345'),
				(err) => err.code === 'session/pairing-host-failed'
			)
			assert.equal(manager.pendingCode, undefined)
		} finally {
			await manager.dispose()
		}
	})
}
