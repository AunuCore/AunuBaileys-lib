// fix310-1701-client-seed-proto-key-not-laundered.test.mjs —
// HB-729 addendum 53 (fix1701): the client snapshot
// forwarded unknown seed keys with a plain assignment,
// so an own "__proto__" key installed the snapshot's
// prototype instead of becoming an own key: the
// closed-key verdict saw no unknown key, and the
// inherited me/advSecretKey loaded as a registered
// identity the direct normalize refuses. Forwarding
// now defines the key as an own property.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const b64 = (u8) => Buffer.from(u8).toString('base64')
const idPair = generateX25519KeyPair()
const noisePair = generateX25519KeyPair()
const base = {
	identityKey: { public: b64(idPair.publicKey), private: b64(idPair.privateKey) },
	noiseKey: { public: b64(noisePair.publicKey), private: b64(noisePair.privateKey) },
	registrationId: 1234
}
const smuggledJson =
	JSON.stringify(base).slice(0, -1) +
	',"__proto__":{"me":{"id":"628222@s.whatsapp.net","name":"Smuggled"},"advSecretKey":"' +
	b64(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 256)) +
	'"}}'
const foreignJson = JSON.stringify(base).slice(0, -1) + ',"mee":{"id":"628222@s.whatsapp.net"}}'
const validJson = JSON.stringify({ ...base, me: { id: '628111@s.whatsapp.net' } })

const mkTransport = () => ({
	connect: async () => {
		throw new Error('offline probe transport')
	},
	send: () => {},
	close: () => {},
	dispose: () => {},
	onData: () => () => {},
	onClose: () => () => {},
	onError: () => () => {}
})

const runClient = async (seedJson) => {
	const client = createClient({
		url: 'wss://example.invalid/ws',
		transportFactory: mkTransport,
		credsStore: new MemoryCredsStore(),
		initialCreds: JSON.parse(seedJson)
	})
	let err
	try {
		await client.connect()
	} catch (e) {
		err = e
	}
	const creds = client.creds()
	await client.end().catch(() => {})
	return { err, creds }
}

test('control: direct normalize refuses the __proto__ seed', () => {
	assert.throws(() => normalizeCredentials(JSON.parse(smuggledJson)), (err) => err && err.code === 'session/bad-credentials')
})

test('control: an ordinary foreign key is refused through the client path', async () => {
	const { err, creds } = await runClient(foreignJson)
	assert.equal(err?.code, 'session/bad-credentials')
	assert.equal(creds?.me, undefined)
})

test('control: a valid registered seed loads through the client path', async () => {
	const { creds } = await runClient(validJson)
	assert.equal(creds?.me?.id, '628111@s.whatsapp.net')
})

test('a __proto__ seed key is not laundered into a registered identity', async () => {
	const { err, creds } = await runClient(smuggledJson)
	assert.equal(err?.code, 'session/bad-credentials', 'the closed-key verdict refuses the seed')
	assert.equal(creds?.me, undefined, 'no smuggled identity loads')
	assert.equal(creds?.advSecretKey, undefined, 'no smuggled secret loads')
})
