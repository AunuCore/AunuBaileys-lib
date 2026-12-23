// fix1543-no-proactive-sync.test.mjs — HB-1035 addendum 59,
// superseded in part by addendum 60.
//
// Addendum 59 removed both proactive triggers on the theory
// that a proactive sync clears the server dirty bits before
// the dirty stanza. The seeded diag.23 field run falsified
// that theory: no sync iq at all, dirty still absent, ping
// still withheld, and no post-ping frames (diag.21, with the
// open-time sync, had them). Addendum 60 restores the
// registration resync (donor behavior); drain completion
// still does not resync.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

test('registration fires the open-time sync; drain completion adds none; the dirty mark syncs again', async () => {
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
		// Registration fires the open-time resync (addendum 60).
		const openDeadline = Date.now() + 30_000
		while (Date.now() < openDeadline && syncCount() < 1) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		assert.ok(syncCount() >= 1, 'registration fires the open-time sync')
		const afterOpen = syncCount()
		// Drain completion adds no further sync (addendum 59 stands).
		rig.sendNode({ tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'offline', attrs: { count: '0' } }] })
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.equal(syncCount(), afterOpen, 'drain completion fires no extra sync')
		// The dirty mark syncs again.
		rig.sendNode({ tag: 'ib', attrs: { from: 's.whatsapp.net' }, content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '1700000001' } }] })
		const deadline = Date.now() + 30_000
		while (Date.now() < deadline && syncCount() <= afterOpen) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		assert.ok(syncCount() > afterOpen, 'dirty mark fires another sync')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
