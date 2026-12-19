// fix1386 (HB-982 addendum 176): unknown-key and
// rejected-value refusals on the connection/pairing surfaces
// (backoff, WsTransport, reconnect manager, PairingMachine,
// PairingCodeManager, FrameReassembler, client options,
// wa-version, client payload) interpolated the refused key
// or value whole into the message and context. The echoes
// are now capped at 512 well-formed code units.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload, createClient, fetchLatestWaVersion } from '../dist/esm/client/index.js'
import { FrameReassembler, PairingCodeManager, PairingMachine, generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { WsTransport, backoffDelay } from '../dist/esm/kernel/transport/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const LONG = 'k'.repeat(100_000)

const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}
const captureAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

const assertCapped = (err, label) => {
	assert.ok(err.message.length <= 800, `${label}: message capped (got ${err.message.length})`)
	assert.ok(!err.message.includes(LONG), `${label}: the whole value does not ride into the message`)
	const ctxKey = err.context?.key
	if (ctxKey !== undefined) {
		assert.ok(ctxKey.length <= 512, `${label}: context key capped at 512 (got ${ctxKey.length})`)
	}
}

test('fix1386: backoff options refusal caps the key echo', () => {
	assertCapped(capture(() => backoffDelay(0, { [LONG]: 1 })), 'backoff')
	assert.equal(backoffDelay(0), 1000, 'control: the default schedule still answers')
})

test('fix1386: WsTransport options refusals cap the key echo', () => {
	assertCapped(capture(() => new WsTransport({ url: 'wss://fake.invalid', [LONG]: 1 })), 'ws options')
	assertCapped(capture(() => new WsTransport({ url: 'wss://fake.invalid', reconnect: { [LONG]: 1 } })), 'ws reconnect options')
})

test('fix1386: reconnect manager refusals cap key and value echoes', () => {
	assertCapped(capture(() => createReconnectManager({ [LONG]: 1 })), 'reconnect key')
	const err = capture(() => createReconnectManager({ maxAttempts: LONG }))
	assert.ok(err.message.length <= 800, 'reconnect value: message capped')
	assert.ok((err.context?.maxAttempts ?? '').length <= 512, 'reconnect value: context capped')
})

test('fix1386: PairingMachine refusals cap key, value and event echoes', () => {
	assertCapped(capture(() => new PairingMachine({ [LONG]: 1 })), 'pairing key')
	assertCapped(capture(() => new PairingMachine({ maxAttempts: LONG })), 'pairing value')
	const machine = new PairingMachine()
	const err = capture(() => machine.dispatch(LONG))
	assertCapped(err, 'pairing event')
	assert.ok((err.context?.event ?? '').length <= 512, 'pairing event: context capped')
})

test('fix1386: PairingCodeManager options refusal caps the key echo', () => {
	assertCapped(capture(() => new PairingCodeManager({ [LONG]: 1 })), 'pairing-code key')
})

test('fix1386: FrameReassembler options refusal caps the key echo', () => {
	assertCapped(capture(() => new FrameReassembler({ [LONG]: 1 })), 'frame key')
})

test('fix1386: client options refusals cap key and value echoes', () => {
	assertCapped(capture(() => createClient({ url: 'wss://fake.invalid', [LONG]: 1 })), 'client key')
	assertCapped(capture(() => createClient({ url: 'wss://fake.invalid', pairingMode: LONG })), 'client pairingMode value')
})

test('fix1386: wa-version refusals cap key and value echoes', async () => {
	assertCapped(await captureAsync(() => fetchLatestWaVersion({ [LONG]: 1 })), 'version key')
	assertCapped(await captureAsync(() => fetchLatestWaVersion({ timeoutMs: LONG })), 'version value')
})

test('fix1386: client payload refusals cap key and value echoes', () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const creds = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	})
	assertCapped(capture(() => composeClientPayload(creds, { [LONG]: 1 })), 'payload key')
	assertCapped(capture(() => composeClientPayload(creds, { appVersion: [LONG, 0, 0] })), 'payload value')
})

test('fix1386 control: a short unknown key still echoes verbatim', () => {
	const err = capture(() => backoffDelay(0, { baseMS: 5 }))
	assert.ok(err.message.includes('baseMS'))
	assert.equal(err.context?.key, 'baseMS')
})
