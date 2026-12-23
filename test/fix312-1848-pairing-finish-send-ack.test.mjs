// fix1848 (HB-676 addendum 170): the companion-finish flight
// discarded the send ack, so a port answering false/null
// left lastFinishError empty and the pending pairing read
// as if the finish had landed. A false/null ack now records
// lastFinishError like a throw; void/object acks stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')

const makeHarness = async (sendNode) => {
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
			query: async () => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
			}),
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
	await manager.requestPairingCode('6281234567890', 'ABCD2345')
	return manager
}

const primaryHello = () => ({
	tag: 'notification',
	attrs: {},
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'primary_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
})

const flush = async () => {
	for (let i = 0; i < 5; i += 1) {
		await new Promise((resolve) => setImmediate(resolve))
	}
}

for (const [label, sendNode] of [
	['sync false', () => false],
	['async null', async () => null]
]) {
	test(`fix1848: a finish send ack of ${label} records lastFinishError`, async () => {
		const manager = await makeHarness(sendNode)
		assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
		await flush()
		assert.equal(manager.companionFinishAttempts, 1)
		assert.ok(manager.lastCompanionFinishError, 'the refused finish is recorded, not read as landed')
		await manager.dispose()
	})
}

test('fix1848 control: a void finish ack records no error', async () => {
	const manager = await makeHarness(() => {})
	assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
	await flush()
	assert.equal(manager.companionFinishAttempts, 1)
	assert.equal(manager.lastCompanionFinishError, undefined)
	await manager.dispose()
})
