// fix2581 (HB-676 addendum 288): a lawful ack inside a
// port.sendNode companion-finish Promise carrying a
// definitive refusal field on the Promise object itself
// read as a landed finish — the settled ack was judged
// (fix1848), the carrier was not. It now records
// lastFinishError, like the error-only ack already did.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const REF = Buffer.from('ref-test-01', 'utf8')
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeHarness = async (sendNode) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 42
	})
	let sent = 0
	const timers = new Map()
	let timerSeq = 0
	const manager = new PairingCodeManager({
		port: {
			query: async () => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
			}),
			sendNode: (node) => {
				sent += 1
				return sendNode(node)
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
	await manager.requestPairingCode('6281234567890', 'ABCD2345')
	return { manager, sent: () => sent }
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

for (const extra of [{ error: 'refused' }, { acknowledged: false }, { errors: ['refused'] }]) {
	test(`fix2581: a definitive finish ack Promise (${JSON.stringify(extra)}) records lastFinishError`, async () => {
		const { manager, sent } = await makeHarness(() => definitive(undefined, extra))
		assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
		await flush()
		assert.equal(sent(), 1)
		assert.equal(manager.companionFinishAttempts, 1)
		assert.ok(manager.lastCompanionFinishError, 'the refused finish is recorded, not read as landed')
		await manager.dispose()
	})
}

test('fix2581 contrast: an error-only finish ack records lastFinishError', async () => {
	const { manager, sent } = await makeHarness(async () => ({ error: 'refused' }))
	assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
	await flush()
	assert.equal(sent(), 1)
	assert.equal(manager.companionFinishAttempts, 1)
	assert.ok(manager.lastCompanionFinishError)
	await manager.dispose()
})

test('fix2581 control: a finish ack Promise with empty error spellings records no error', async () => {
	for (const extra of [{ acknowledged: true, error: 0, errors: [] }, { error: '' }]) {
		const { manager, sent } = await makeHarness(() => definitive(undefined, extra))
		assert.equal(manager.handleLinkCodeNotification(primaryHello()), true)
		await flush()
		assert.equal(sent(), 1)
		assert.equal(manager.companionFinishAttempts, 1)
		assert.equal(manager.lastCompanionFinishError, undefined)
		await manager.dispose()
	}
})
