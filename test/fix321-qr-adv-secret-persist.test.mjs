// fix321-qr-adv-secret-persist.test.mjs — HB-1050.
// emitNextQr minted advSecretKey in memory only: a restart over the
// same store issued a different ADV secret under the same noiseKey,
// so a scan of the earlier QR could never validate.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [{ tag: 'pair-device', attrs: {}, content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
})

const waitFor = async (predicate, label, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

const advOf = (qr) => qr.split('#')[1].split(',')[3]

test('HB-1050: a minted ADV secret persists before the QR issues and survives restart', async () => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const store = new MemoryCredsStore()
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const initialCreds = {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	}
	const makeClient = (extra = {}) =>
		createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			credsStore: store,
			qrTimeoutMs: 40,
			fetchLatestVersion: async () => [2, 3000, 1056665813],
			reconnect: { enabled: false },
			...extra
		})
	const first = makeClient({ initialCreds })
	const firstQrs = []
	first.events.on('qr', (payload) => firstQrs.push(payload.value))
	// The restart loads from the store alone — no initialCreds
	// override — so the persisted ADV is what it must issue.
	const second = makeClient()
	const secondQrs = []
	second.events.on('qr', (payload) => secondQrs.push(payload.value))
	try {
		await first.connect()
		assert.equal(first.session.state(), 'awaiting-scan')
		await pushNode(rig, pairDeviceStanza('Q1', ['r1']))
		await waitFor(() => firstQrs.length >= 1, 'first qr')
		const stored = await store.load()
		assert.ok(stored?.advSecretKey, 'the minted ADV secret reached the store')
		assert.equal(Buffer.from(stored.advSecretKey).toString('base64'), advOf(firstQrs[0]), 'store ADV matches the issued QR')
		await first.end().catch(() => {})

		await second.connect()
		assert.equal(second.session.state(), 'awaiting-scan')
		await pushNode(rig, pairDeviceStanza('Q2', ['r2']))
		await waitFor(() => secondQrs.length >= 1, 'second qr')
		assert.equal(advOf(secondQrs[0]), advOf(firstQrs[0]), 'restart issues the same ADV secret under the same noiseKey')
	} finally {
		await first.end().catch(() => {})
		await second.end().catch(() => {})
		await rig.close()
	}
})
