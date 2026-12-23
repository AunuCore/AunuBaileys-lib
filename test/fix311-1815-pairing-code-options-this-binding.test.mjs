// fix1815 (HB-775 addendum 15): PairingCodeManager bound its port
// and host methods but snapshotted now/setTimer/clearTimer unbound
// — method timers keeping their map on options landed that state
// on the manager instead. The trio binds to options like the rest.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

test('fix1815: pairing-code clock and timers run with the host options as this', async () => {
	const pairA = generateX25519KeyPair()
	const pairB = generateX25519KeyPair()
	let current = normalizeCredentials({
		identityKey: { public: pairA.publicKey, private: pairA.privateKey },
		noiseKey: { public: pairB.publicKey, private: pairB.privateKey },
		registrationId: 42
	})
	const options = {
		port: {
			query: async () => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'link_code_companion_reg',
						attrs: { stage: 'companion_hello' },
						content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
					}
				]
			}),
			sendNode: () => {}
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
		now() {
			this.nows = (this.nows ?? 0) + 1
			return this.t ?? 1_000_000
		},
		setTimer(fn, ms) {
			this.timers ??= new Map()
			this.sets = (this.sets ?? 0) + 1
			const handle = setTimeout(fn, ms)
			handle.unref?.()
			this.timers.set(handle, ms)
			return handle
		},
		clearTimer(handle) {
			this.clears = (this.clears ?? 0) + 1
			this.timers?.delete(handle)
			clearTimeout(handle)
		}
	}
	const manager = new PairingCodeManager(options)
	const code = await manager.requestPairingCode('6281234567890', 'ABCD2345')
	assert.equal(code.length, 8)
	assert.ok(options.nows >= 1, 'now counted on options')
	assert.ok(options.sets >= 1, 'setTimer kept its map on options')
	await manager.dispose()
	assert.ok(options.clears >= 1, 'clearTimer ran against options state')
})
