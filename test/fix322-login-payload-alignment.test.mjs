// HB-1035 addendum 14, facet 7: login payload alignment.
//
// Field evidence: diag 3.0.20's registered session received no
// ib dirty, no offline_preview and no initial-sync traffic, and
// died at the ~55s establishment deadline, while the healthy
// flight received all of it. The server-side session
// classification happens at login, before any syncd exchange,
// so the payload is the prime suspect. The dive's field diff
// found: webSubPlatform always 0 (healthy: hybrid under
// syncFullHistory), requireFullSync false, an invented locale
// country default, a pushName fallback to the stored name, and
// eSkeyVal carrying the provider's 33-byte prefixed key form
// verbatim. Each leg below asserts the payload bytes the real
// client put on the wire (captured by the rig at handshake),
// decoded with the tree's own payload decoder.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createClient, composeClientPayload } from '../dist/esm/client/index.js'
import { decodeClientPayload } from '../dist/esm/kernel/session/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const waitFor = async (predicate, label, timeoutMs = 15_000) => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		if (predicate()) {
			return
		}

		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${label}`)
		}

		await new Promise((resolve) => setTimeout(resolve, 15))
	}
}

const rawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

const baseCreds = () => ({
	identityKey: rawPair(),
	noiseKey: rawPair(),
	registrationId: 4242
})

const registeredCreds = () => ({ ...baseCreds(), me: { id: '6212345:7@s.whatsapp.net', name: 'Rig User' } })

const rigScript = (node) => {
	if (node.tag === 'iq' && node.attrs?.id) {
		const first = Array.isArray(node.content) ? node.content[0] : undefined
		const content =
			first?.tag === 'digest'
				? [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }]
				: first?.tag === 'count'
					? [{ tag: 'count', attrs: { value: '50' } }]
					: first?.tag === 'props'
						? [{ tag: 'props', attrs: { hash: 'hash-1' } }]
						: []
		return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? 's.whatsapp.net' }, content }
	}

	return undefined
}

const startClient = async (initialCreds, payloadOptions) => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds,
		...(payloadOptions !== undefined ? { payloadOptions } : {}),
		reconnect: { enabled: false }
	})
	return { rig, client }
}

const stopAll = async ({ rig, client }) => {
	await client.end().catch(() => {})
	await rig.close()
}

test('HB-1035 add. 14: the login payload declares a full-sync companion (hybrid webSubPlatform, no invented country or pushName)', async () => {
	const { rig, client } = await startClient(registeredCreds())
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// The rig shares this process: its socket handler can lag
		// the client's open by a macrotask.
		await waitFor(() => rig.clientPayloads.length === 1, 'handshake payload captured')
		const payload = decodeClientPayload(rig.clientPayloads[0])
		assert.equal(payload.passive, true, 'login passive')
		assert.equal(payload.pull, true, 'login pull')
		assert.equal(payload.webInfo?.webSubPlatform, 0, 'WEB_BROWSER default matches the registered companion platform (HB-1035 add. 21)')
		assert.equal(payload.pushName, undefined, 'the stored name is not a payload source')
		assert.equal(payload.userAgent?.localeCountryIso31661Alpha2, 'US', 'the flight-default locale country rides out (HB-1035 addendum 53)')
		assert.equal(payload.userAgent?.localeLanguageIso6391, 'en')
		assert.equal(payload.userAgent?.platform, 14, 'userAgent platform WEB')
		assert.equal(payload.connectType, 1)
		assert.equal(payload.connectReason, 1)
		assert.equal(payload.lidDbMigrated, false)
		assert.equal(payload.username, 6212345)
		assert.equal(payload.device, 7)
		assert.equal(payload.devicePairingData, undefined, 'a login payload carries no pairing data')
	} finally {
		await stopAll({ rig, client })
	}
})

test('HB-1035 add. 14: syncFullHistory false declares WEB_BROWSER; stated country and pushName ride out', async () => {
	const { rig, client } = await startClient(registeredCreds(), {
		syncFullHistory: false,
		countryCode: 'ID',
		pushName: 'Stated Name'
	})
	try {
		await client.connect()
		await waitFor(() => rig.clientPayloads.length === 1, 'handshake payload captured')
		const payload = decodeClientPayload(rig.clientPayloads[0])
		assert.equal(payload.webInfo?.webSubPlatform, 0, 'WEB_BROWSER for a limited-sync companion')
		assert.equal(payload.userAgent?.localeCountryIso31661Alpha2, 'ID', 'the stated country rides out')
		assert.equal(payload.pushName, 'Stated Name', 'the stated pushName rides out')
	} finally {
		await stopAll({ rig, client })
	}
})

test('HB-1035 add. 14: an explicit webSubPlatform pin wins over the syncFullHistory default', async () => {
	const { rig, client } = await startClient(registeredCreds(), { webSubPlatform: 2 })
	try {
		await client.connect()
		await waitFor(() => rig.clientPayloads.length === 1, 'handshake payload captured')
		const payload = decodeClientPayload(rig.clientPayloads[0])
		assert.equal(payload.webInfo?.webSubPlatform, 2, 'the DARWIN pin wins')
	} finally {
		await stopAll({ rig, client })
	}
})

test('HB-1035 add. 20: the registration payload carries requireFullSync and the 33-byte prefixed pairing keys', async () => {
	const { rig, client } = await startClient(baseCreds())
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		await waitFor(() => rig.clientPayloads.length === 1, 'handshake payload captured')
		const payload = decodeClientPayload(rig.clientPayloads[0])
		assert.equal(payload.passive, false, 'registration passive')
		assert.equal(payload.pull, false, 'registration pull')
		assert.equal(payload.webInfo?.webSubPlatform, 0, 'WEB_BROWSER default matches the registered companion platform (HB-1035 add. 21)')
		const pairing = payload.devicePairingData
		assert.ok(pairing, 'a registration payload carries devicePairingData')
		assert.equal(pairing.deviceProps.requireFullSync, true, 'the companion declares full sync at pairing')
		assert.equal(pairing.deviceProps.os, 'Chrome')
		assert.equal(pairing.deviceProps.platformType, 1)
		assert.equal(pairing.eSkeyVal.length, 33, 'eSkeyVal is the 33-byte type-prefixed key')
		assert.equal(pairing.eSkeyVal[0], 0x05, 'eSkeyVal carries the 0x05 type prefix')
		assert.equal(pairing.eIdent.length, 33, 'eIdent is the 33-byte type-prefixed key')
		assert.equal(pairing.eIdent[0], 0x05, 'eIdent carries the 0x05 type prefix')
		assert.deepEqual([...pairing.eRegid], [0, 0, 0x10, 0x92], 'eRegid is the registration id big-endian')
		assert.deepEqual([...pairing.eKeytype], [5], 'eKeytype is the 0x05 type byte')
		assert.equal(pairing.eSkeyId.length, 3, 'eSkeyId is 3-byte big-endian')
		assert.equal(pairing.eSkeySig.length, 64, 'eSkeySig is the 64-byte signature')
		// The payload appVersion comes from the connect-time
		// resolver; buildHash must be the md5 of THAT version
		// string, whichever version the resolver picked.
		const av = payload.userAgent.appVersion
		const versionString = [av.primary, av.secondary, av.tertiary].join('.')
		assert.deepEqual(
			Buffer.from(pairing.buildHash),
			createHash('md5').update(versionString).digest(),
			'buildHash is the md5 of the payload appVersion string'
		)
	} finally {
		await stopAll({ rig, client })
	}
})

test('HB-1035 add. 14: syncFullHistory false registers a limited-sync companion', async () => {
	const { rig, client } = await startClient(baseCreds(), { syncFullHistory: false })
	try {
		await client.connect()
		await waitFor(() => rig.clientPayloads.length === 1, 'handshake payload captured')
		const payload = decodeClientPayload(rig.clientPayloads[0])
		assert.equal(payload.webInfo?.webSubPlatform, 0)
		assert.equal(payload.devicePairingData.deviceProps.requireFullSync, false)
	} finally {
		await stopAll({ rig, client })
	}
})

const normalizedCreds = () => {
	// HB-795 add. 43 (3.0.22): genuine X25519 pairs.
	const pair = () => {
		const generated = generateX25519KeyPair()
		return { publicKey: generated.publicKey, privateKey: generated.privateKey }
	}
	return { identityKey: pair(), noiseKey: pair(), registrationId: 4242 }
}

test('HB-1035 add. 20: the composer keeps the 33-byte prefixed signed pre-key verbatim and prefixes a raw 32-byte key', () => {
	const creds = normalizedCreds()
	const prefixed = Buffer.concat([Buffer.from([0x05]), Buffer.alloc(32, 0x22)])
	const payload = composeClientPayload(creds, {}, {
		signedPreKey: { keyId: 987654, publicKey: prefixed, signature: Buffer.alloc(64, 0x33) }
	})
	assert.equal(payload.devicePairingData.eSkeyVal.length, 33)
	assert.deepEqual(Buffer.from(payload.devicePairingData.eSkeyVal), prefixed, 'the prefixed form rides verbatim')
	const rawPayload = composeClientPayload(creds, {}, {
		signedPreKey: { keyId: 987654, publicKey: Buffer.alloc(32, 0x22), signature: Buffer.alloc(64, 0x33) }
	})
	assert.deepEqual(Buffer.from(rawPayload.devicePairingData.eSkeyVal), prefixed, 'a raw 32-byte key gains the 0x05 prefix')
	assert.throws(
		() =>
			composeClientPayload(creds, {}, {
				signedPreKey: { keyId: 987654, publicKey: Buffer.concat([Buffer.from([0x06]), Buffer.alloc(32, 0x22)]), signature: Buffer.alloc(64, 0x33) }
			}),
		/0x05 type prefix/,
		'a 33-byte key without the 0x05 prefix is refused'
	)
	assert.equal(payload.devicePairingData.deviceProps.requireFullSync, true)
})

test('HB-1035 add. 14: a non-boolean syncFullHistory is refused at the composer', () => {
	assert.throws(
		() => composeClientPayload(normalizedCreds(), { syncFullHistory: 'yes' }, {
			signedPreKey: { keyId: 1, publicKey: Buffer.alloc(32, 0x22), signature: Buffer.alloc(64, 0x33) }
		}),
		(err) => err.code === 'session/bad-client-payload-options'
	)
})

test('HB-1035 add. 14: the success stanza companion_enc_static and abprops are stored (facet 7 success attrs)', async () => {
	// A props reply without a hash, so the success abprops is
	// the only hash source and must seed lastPropHash.
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				const first = Array.isArray(node.content) ? node.content[0] : undefined
				const content =
					first?.tag === 'digest'
						? [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }]
						: first?.tag === 'count'
							? [{ tag: 'count', attrs: { value: '50' } }]
							: first?.tag === 'props'
								? [{ tag: 'props', attrs: {} }]
								: []
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? 's.whatsapp.net' }, content }
			}

			return undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await waitFor(() => rig.connections[0]?.clientPayload !== undefined, 'rig handshake settled')
		await rig.connections[0].sendNode({
			tag: 'success',
			attrs: {
				t: '1765000000',
				lid: '999888@lid',
				mc_ep_version: '1',
				abprops: 'hash-success',
				creation: '1765000000',
				companion_enc_static: 'opaque-companion-value'
			},
			content: []
		})
		await waitFor(() => client.creds().companionEncStatic === 'opaque-companion-value', 'companion_enc_static stored')
		assert.equal(client.creds().lastPropHash, 'hash-success', 'abprops seeds the props hash')
		// A later success must not overwrite the stored hash:
		// the props reply stays the fresher source.
		await rig.connections[0].sendNode({
			tag: 'success',
			attrs: { t: '1765000100', abprops: 'hash-later', companion_enc_static: 'opaque-2' },
			content: []
		})
		await waitFor(() => client.creds().companionEncStatic === 'opaque-2', 'second companion_enc_static stored')
		assert.equal(client.creds().lastPropHash, 'hash-success', 'abprops does not overwrite a stored hash')
	} finally {
		await stopAll({ rig, client })
	}
})
