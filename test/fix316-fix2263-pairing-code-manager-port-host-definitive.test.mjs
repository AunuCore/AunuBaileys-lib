// fix2263 (HB-945 addendum 6): a lawful pairing port/host
// beside a definitive refusal field was accepted as the
// manager's foundation. It now refuses construction with
// session/bad-pairing-code-options, like the error-only port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'

const isBadOptions = (err) => err instanceof KernelError && err.code === 'session/bad-pairing-code-options'
const port = () => ({
	query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
	sendNode: () => {}
})
const host = () => ({
	getCreds: () => undefined,
	setCreds: () => {},
	saveCreds: async () => {},
	isRegistered: () => false
})

test('fix2263 control: lawful port and host construct', async () => {
	const manager = new PairingCodeManager({ port: port(), host: host() })
	assert.equal(manager.hasPendingPairing, false)
	await manager.dispose()
	// Legacy no-data fields stay lawful in this domain.
	const legacy = new PairingCodeManager({
		port: { ...port(), error: 0 },
		host: { ...host(), error: [] }
	})
	await legacy.dispose()
})

for (const [label, options] of [
	['port error', () => ({ port: { ...port(), error: 'refused' }, host: host() })],
	['host acknowledged-false', () => ({ port: port(), host: { ...host(), acknowledged: false } })],
	['error-only port contrast', () => ({ port: { error: 'refused' }, host: host() })]
]) {
	test(`fix2263: ${label} refuses construction`, () => {
		assert.throws(() => new PairingCodeManager(options()), isBadOptions)
	})
}
