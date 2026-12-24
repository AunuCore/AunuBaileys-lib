// fix2051 (HB-982 addendum 229): a caller-supplied query id had
// no length cap, so a megabyte-long id rode whole as a pending
// key and echoed whole in error message and context. An overlong
// supplied id now refuses structured with a capped echo. Fully
// offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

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

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id || node.attrs?.xmlns === 'probe') {
		return undefined
	}
	return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' }, content: [] }
}

const makeClient = async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	await client.connect()
	await tick(600)
	return { rig, client }
}

test('fix2051: an overlong supplied query id refuses with a capped echo', async () => {
	const { rig, client } = await makeClient()
	try {
		const huge = 'q'.repeat(100_000)
		await assert.rejects(
			client.session.query({ tag: 'iq', attrs: { id: huge, to: '@s.whatsapp.net', type: 'get', xmlns: 'probe' }, content: [] }),
			(err) => {
				assert.equal(err.code, 'session/bad-query-node')
				assert.ok(err.message.length < 600, `message echo capped, got ${err.message.length}`)
				assert.ok(String(err.context?.id ?? '').length <= 512, 'context echo capped')
				assert.equal(err.context?.idLength, 100_000)
				return true
			}
		)
		await assert.rejects(
			client.session.query({ tag: 'iq', attrs: { id: 'q'.repeat(1025), to: '@s.whatsapp.net', type: 'get', xmlns: 'probe' }, content: [] }),
			(err) => err.code === 'session/bad-query-node'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close().catch(() => {})
	}
})

test('fix2051 control: a short supplied id still pends and times out naming it', async () => {
	const { rig, client } = await makeClient()
	try {
		await assert.rejects(
			client.session.query({ tag: 'iq', attrs: { id: 'q1', to: '@s.whatsapp.net', type: 'get', xmlns: 'probe' }, content: [] }, 300),
			(err) => err.code === 'session/query-timeout' && err.context?.id === 'q1'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close().catch(() => {})
	}
})
