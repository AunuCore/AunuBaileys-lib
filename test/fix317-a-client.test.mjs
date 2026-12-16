// fix317-a-client.test.mjs — HB-1018 add. 12 + HB-975 add. 6
// regression tests.
//
// HB-1018 add. 12: whitespace residue in query() and the handshake
// payload. A whitespace-only query id was sent verbatim and could
// never be matched; whitespace-only to/xmlns registered a response
// binding no real response satisfies, stranding the query until
// timeout; blank string payload fields (mcc/device/pushName/locale)
// rode into the handshake; a blank me.id composed a payload with
// the username silently missing. Blank ids/bindings now count as
// absent (like ''), explicit blank payload fields are refused
// structured, me.id follows the creds identity rule, and a blank
// stored me.name counts as no name.
//
// HB-975 add. 6: ReconnectManager hooks onSocket/versionProvider/
// onGiveUp/isLoggedOutClose were snapshotted without typeof
// validation (unlike sleep/now/onWaiting/connect), so a
// non-function hook failed silently forever. All four are now
// refused at construction with runtime/reconnect-invalid-options.
//
// Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload, createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const withClient = async (run) => {
	const rig = await startFakeServer({
		script: (node) =>
			node.tag === 'iq' && node.attrs?.id
				? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net', xmlns: 'w:p' }, content: [] }
				: undefined
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		keepAliveIntervalMs: 60000,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		await run(client, rig)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
}

const ping = (attrs) => ({ tag: 'iq', attrs, content: [{ tag: 'ping', attrs: {} }] })

test('HB-1018 add. 12: whitespace-only query id counts as no id and a generated one is sent', async () => {
	await withClient(async (client, rig) => {
		const spaced = await client.query(ping({ id: ' ', to: 's.whatsapp.net', xmlns: 'w:p', type: 'get' }), 2000)
		assert.match(spaced.attrs.id, /^v3q-/)
		assert.equal(rig.receivedNodes.filter((node) => node.tag === 'iq' && node.attrs?.id === ' ').length, 0)
		// Controls: '' already generated, a real id is preserved.
		const empty = await client.query(ping({ id: '', to: 's.whatsapp.net', xmlns: 'w:p', type: 'get' }), 2000)
		assert.match(empty.attrs.id, /^v3q-/)
		const named = await client.query(ping({ id: 'fix317-named', to: 's.whatsapp.net', xmlns: 'w:p', type: 'get' }), 2000)
		assert.equal(named.attrs.id, 'fix317-named')
	})
})

test('HB-1018 add. 12: whitespace-only to/xmlns/type count as absent in the response binding', async () => {
	await withClient(async (client) => {
		const spaceTo = await client.query(ping({ to: ' ', xmlns: 'w:p', type: 'get' }), 2000)
		assert.equal(spaceTo.attrs.type, 'result')
		const spaceXmlns = await client.query(ping({ to: 's.whatsapp.net', xmlns: ' ', type: 'get' }), 2000)
		assert.equal(spaceXmlns.attrs.type, 'result')
		const spaceType = await client.query(ping({ to: 's.whatsapp.net', xmlns: 'w:p', type: ' ' }), 2000)
		assert.equal(spaceType.attrs.type, 'result')
		// Control: a real binding mismatch still strands the query —
		// the binding was not disabled wholesale.
		await assert.rejects(
			client.query(ping({ to: 'other.example', xmlns: 'w:p', type: 'get' }), 300),
			(err) => err.code === 'session/query-timeout'
		)
	})
})

test('HB-1018 add. 12: blank string payload fields are refused structured', () => {
	const creds = registeredCreds()
	for (const options of [
		{ mcc: ' ' },
		{ mnc: '' },
		{ device: '' },
		{ pushName: ' ' },
		{ localeLanguageIso6391: ' ' },
		{ countryCode: ' ' },
		{ osVersion: ' ' },
		{ osBuildNumber: '' },
		{ manufacturer: ' ' },
		{ phoneId: ' ' }
	]) {
		assert.throws(
			() => composeClientPayload(creds, options),
			(err) => err.code === 'session/bad-client-payload-options',
			JSON.stringify(options)
		)
	}
	// Controls: real values compose, a non-string still refuses.
	const payload = composeClientPayload(creds, { mcc: '510', device: 'Desktop', pushName: 'Rig', localeLanguageIso6391: 'id' })
	assert.equal(payload.userAgent.mcc, '510')
	assert.equal(payload.pushName, 'Rig')
	assert.throws(
		() => composeClientPayload(creds, { mcc: 42 }),
		(err) => err.code === 'session/bad-client-payload-options'
	)
	// devicePropsOs only reaches the wire in registration mode.
	const { me: _me, ...rest } = creds
	const unregistered = {
		...rest,
		identityKey: { publicKey: creds.identityKey.public, privateKey: creds.identityKey.private },
		noiseKey: { publicKey: creds.noiseKey.public, privateKey: creds.noiseKey.private }
	}
	const registration = { signedPreKey: { keyId: 1, publicKey: generateX25519KeyPair().publicKey, signature: new Uint8Array(64) } }
	assert.throws(
		() => composeClientPayload(unregistered, { devicePropsOs: ' ' }, registration),
		(err) => err.code === 'session/bad-client-payload-options'
	)
})

test('HB-1018 add. 12: blank me.id is refused like the creds boundary, blank me.name counts as no name', () => {
	const creds = registeredCreds()
	for (const id of [' ', '', '12 628345@s.whatsapp.net']) {
		assert.throws(
			() => composeClientPayload({ ...creds, me: { id, name: 'Rig' } }, {}),
			(err) => err.code === 'session/bad-credentials',
			JSON.stringify(id)
		)
	}
	const blankName = composeClientPayload({ ...creds, me: { id: '6212345@s.whatsapp.net', name: ' ' } }, {})
	assert.equal(blankName.username, 6212345)
	assert.equal(blankName.pushName, undefined)
	// An explicit pushName still wins over a blank stored name.
	const named = composeClientPayload({ ...creds, me: { id: '6212345@s.whatsapp.net', name: '' } }, { pushName: 'Rig' })
	assert.equal(named.pushName, 'Rig')
})

test('HB-975 add. 6: non-function ReconnectManager hooks are refused at construction', async () => {
	const connect = async () => {
		throw new Error('no')
	}
	for (const options of [
		{ onSocket: 'x' },
		{ versionProvider: 'x' },
		{ onGiveUp: 'x' },
		{ isLoggedOutClose: 'x' },
		{ sleep: 'x' }
	]) {
		assert.throws(
			() => createReconnectManager({ connect, ...options }),
			(err) => err.code === 'runtime/reconnect-invalid-options',
			JSON.stringify(options)
		)
	}
	// Control: real function hooks are accepted.
	const manager = createReconnectManager({
		connect,
		onSocket: () => {},
		versionProvider: async () => undefined,
		onGiveUp: () => {},
		isLoggedOutClose: () => false
	})
	await manager.dispose()
})

// HB-729 add. 6: boolean socket/pairing options were coerced by
// truthiness — reconnect.enabled 'false' (env/JSON string) kept
// reconnecting, requireFullSync 'false' composed verbatim and
// encoded on the wire as true. Both are now refused structured.
test('HB-729 add. 6: non-boolean reconnect.enabled is refused at construction', () => {
	for (const enabled of ['false', 0, 'yes', null]) {
		assert.throws(
			() => createClient({ url: 'wss://example.invalid/ws', initialCreds: registeredCreds(), reconnect: { enabled } }),
			(err) => err.code === 'config/bad-client-options',
			`enabled=${String(enabled)}`
		)
	}
	for (const enabled of [true, false, undefined]) {
		const client = createClient({ url: 'wss://example.invalid/ws', initialCreds: registeredCreds(), reconnect: { enabled } })
		assert.ok(client)
	}
})

test('HB-729 add. 6: non-boolean requireFullSync is refused in registration payload', () => {
	const registered = registeredCreds()
	const { me: _me, ...rest } = registered
	const creds = {
		...rest,
		identityKey: { publicKey: registered.identityKey.public, privateKey: registered.identityKey.private },
		noiseKey: { publicKey: registered.noiseKey.public, privateKey: registered.noiseKey.private }
	}
	const registration = { signedPreKey: { keyId: 1, publicKey: generateX25519KeyPair().publicKey, signature: new Uint8Array(64) } }
	for (const requireFullSync of ['false', 0, 'yes']) {
		assert.throws(
			() => composeClientPayload(creds, { requireFullSync }, registration),
			(err) => err.code === 'session/bad-client-payload-options',
			`requireFullSync=${String(requireFullSync)}`
		)
	}
	const payload = composeClientPayload(creds, { requireFullSync: true }, registration)
	assert.equal(payload.devicePairingData.deviceProps.requireFullSync, true)
})

// HB-975 add. 8: buildPairingCompanionHelloNode validated phone/code
// but fed ephemeralPublicKey straight to Buffer.from — undefined/42
// threw a raw TypeError, 0/5-byte keys and strings rode into the
// stanza. The ephemeral key must be exactly 32 bytes.
test('HB-975 add. 8: ephemeralPublicKey must be a 32-byte Uint8Array', async () => {
	const { buildPairingCompanionHelloNode } = await import('../dist/esm/kernel/session/index.js')
	const base = { phone: '628123456789', code: 'ABCD1234' }
	for (const ephemeralPublicKey of [undefined, null, 42, 'abc', new Uint8Array(0), new Uint8Array(5), new Uint8Array(33)]) {
		assert.throws(
			() => buildPairingCompanionHelloNode({ ...base, ephemeralPublicKey }),
			(err) => err.code === 'session/bad-pairing-ephemeral',
			`ephemeral=${String(ephemeralPublicKey)}`
		)
	}
	const node = buildPairingCompanionHelloNode({ ...base, ephemeralPublicKey: new Uint8Array(32).fill(7) })
	const stage = node.content[0]
	const ephemeral = stage.content.find((child) => child.tag === 'ephemeral')
	assert.equal(ephemeral.content.length, 32)
})
