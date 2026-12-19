// fix1543-no-proactive-sync.test.mjs — HB-1035 addendum 59.
//
// Field evidence (diag.17-22): proactive sync completed 5/5
// every run, yet the dirty stanza never arrived and ping was
// withheld. The recorded healthy flow syncs only on the
// dirty mark; a proactive sync clears the server dirty bits
// before delivery, so the clean never fires.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

test('registration and drain completion fire no sync iq; the dirty mark does', async () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				const child = Array.isArray(node.content) ? node.content[0] : undefined
				if (node.attrs.xmlns === 'encrypt' && child?.tag === 'count') {
					return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [{ tag: 'count', attrs: { value: '30' } }] }
				}
				if (node.attrs.xmlns === 'encrypt' && child?.tag === 'digest') {
					return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [{ tag: 'digest', attrs: {}, content: new Uint8Array(32) }] }
				}
				if (node.attrs.xmlns === 'w:sync:app:state') {
					return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [{ tag: 'sync', attrs: {}, content: [{ tag: 'collection', attrs: { name: 'critical_block', version: '1' }, content: [] }] }] }
				}
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [] }
			}
			return undefined
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' },
			appStateSyncKeys: [{ keyId: Buffer.from('testkey').toString('base64'), keyData: Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 1)).toString('base64') }]
		},
		reconnect: { enabled: false }
	})
	const syncCount = () => rig.receivedNodes.filter((node) => node.tag === 'iq' && node.attrs.xmlns === 'w:sync:app:state').length
	try {
		const connecting = client.connect()
		const hsDeadline = Date.now() + 30_000
		while (Date.now() < hsDeadline && rig.clientPayloads.length < 1) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		rig.sendNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await connecting
		// Let housekeeping settle, then complete an offline drain.
		await new Promise((resolve) => setTimeout(resolve, 300))
		rig.sendNode({ tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'offline', attrs: { count: '0' } }] })
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(syncCount(), 0, 'no proactive sync after registration + drain')
		// The dirty mark is the sync trigger.
		rig.sendNode({ tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '1700000001' } }] })
		const deadline = Date.now() + 30_000
		while (Date.now() < deadline && syncCount() < 1) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		assert.ok(syncCount() >= 1, 'dirty mark fires the sync')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
