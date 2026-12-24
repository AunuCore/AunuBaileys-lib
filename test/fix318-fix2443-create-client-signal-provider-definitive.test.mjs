// fix2443 (HB-676 addendum 269): a lawful signalProvider —
// or one of its methods — carrying definitive failure fields
// (acknowledged:false or a non-empty error/errors) was
// accepted at construction identical to the control. It now
// takes the config/bad-client-options verdict of its path,
// like the error-only provider already did. The credsStore
// pairing-window methods beside it take the same judgement
// (same-class extension). Fully offline; nothing connects.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const withFields = (value, fields) => Object.assign(value, fields)

const PROVIDER_METHODS = [
	'identityKeyPair',
	'registrationId',
	'generatePreKeys',
	'generateSignedPreKey',
	'ownPreKeyBundle',
	'processPeerBundle',
	'resetPeer',
	'peerSessionInfo',
	'encryptForPeer',
	'decryptFromPeer',
	'createGroupSession',
	'rotateGroupSession',
	'processGroupDistribution',
	'encryptForGroup',
	'decryptFromGroup',
	'loadGroupSenderKeyHolders',
	'saveGroupSenderKeyHolders'
]

const makeProvider = () => {
	const provider = { kind: 'test-provider' }
	for (const method of PROVIDER_METHODS) {
		provider[method] = () => undefined
	}

	return provider
}

const baseOptions = () => ({
	url: 'wss://example.invalid/ws',
	reconnect: { enabled: false },
	signalProvider: makeProvider()
})

test('fix2443 control: a lawful signalProvider constructs idle', async () => {
	const options = baseOptions()
	options.signalProvider.encryptForPeer = withFields(options.signalProvider.encryptForPeer, { error: '' })
	const client = createClient(options)
	try {
		assert.equal(client.session.state(), 'idle')
	} finally {
		await client.end()
	}
})

for (const [label, mutate] of [
	['provider error', (o) => { o.signalProvider = withFields(o.signalProvider, { error: 'refused' }) }],
	['provider acknowledged-false', (o) => { o.signalProvider = withFields(o.signalProvider, { acknowledged: false }) }],
	['provider errors', (o) => { o.signalProvider = withFields(o.signalProvider, { errors: ['refused'] }) }],
	['required method error', (o) => { o.signalProvider.encryptForPeer = withFields(o.signalProvider.encryptForPeer, { error: 'refused' }) }],
	['required method error-zero (client domain)', (o) => { o.signalProvider.identityKeyPair = withFields(o.signalProvider.identityKeyPair, { error: 0 }) }],
	['optional holder method acknowledged-false', (o) => { o.signalProvider.loadGroupSenderKeyHolders = withFields(o.signalProvider.loadGroupSenderKeyHolders, { acknowledged: false }) }],
	['error-only provider contrast', (o) => { o.signalProvider = { error: 'refused' } }]
]) {
	test(`fix2443: ${label} refuses construction`, () => {
		const options = baseOptions()
		mutate(options)
		assert.throws(() => createClient(options), isCode('config/bad-client-options'))
	})
}

for (const method of ['loadPairingWindow', 'savePairingWindow', 'clearPairingWindow']) {
	test(`fix2443 same-class: credsStore.${method} definitive refuses construction`, () => {
		const options = baseOptions()
		options.credsStore = {
			load: async () => undefined,
			save: async () => {},
			[method]: withFields(async () => {}, { error: 'refused' })
		}
		assert.throws(() => createClient(options), isCode('config/invalid-creds-store'))
	})
}
