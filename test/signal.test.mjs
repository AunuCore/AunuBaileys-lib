// L3 boundary tests: the unconnected provider must fail loudly and
// structurally from every operation — never a silent stub.

import assert from 'node:assert/strict'
import test from 'node:test'

import { UnconnectedSignalProvider } from '../dist/esm/signal/index.js'

const OPERATIONS = [
	['identityKeyPair', (p) => p.identityKeyPair()],
	['registrationId', (p) => p.registrationId()],
	['generatePreKeys', (p) => p.generatePreKeys(1, 10)],
	['generateSignedPreKey', (p) => p.generateSignedPreKey(1)],
	['processPeerBundle', (p) => p.processPeerBundle('peer', {})],
	['encryptForPeer', (p) => p.encryptForPeer('peer', new Uint8Array(1))],
	['decryptFromPeer', (p) => p.decryptFromPeer('peer', 'msg', new Uint8Array(1))],
	['createGroupSession', (p) => p.createGroupSession('group')],
	['processGroupDistribution', (p) => p.processGroupDistribution('group', 'sender', new Uint8Array(1))],
	['encryptForGroup', (p) => p.encryptForGroup('group', new Uint8Array(1))],
	['decryptFromGroup', (p) => p.decryptFromGroup('group', 'sender', new Uint8Array(1))]
]

for (const [name, call] of OPERATIONS) {
	test(`unconnected provider: ${name} throws signal/not-connected`, async () => {
		const provider = new UnconnectedSignalProvider()
		await assert.rejects(
			() => call(provider),
			(err) => err.name === 'SignalError' && err.code === 'signal/not-connected' && err.context.operation === name
		)
	})
}
