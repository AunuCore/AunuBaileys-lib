// fix1540-housekeeping-sequence.test.mjs — HB-1035 addendum 57.
//
// Field evidence (diag.17-20): every housekeeping leg
// resolved, yet no dirty stanza, no ping answer, ~50s
// establishment close. The recorded healthy flow runs the
// establishment legs sequentially — count, upload, passive,
// digest — before announcing; v3 launched them in parallel
// with passive ahead of the upload.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

test('housekeeping legs launch in establishment order: count, passive, digest, then announcements', async () => {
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
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})
	try {
		const connecting = client.connect()
		const hsDeadline = Date.now() + 30_000
		while (Date.now() < hsDeadline && rig.clientPayloads.length < 1) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		rig.sendNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await connecting
		const deadline = Date.now() + 30_000
		const kinds = () => rig.receivedNodes.map((node) => {
			if (node.tag === 'ib') return 'unified'
			if (node.tag !== 'iq') return node.tag
			const child = Array.isArray(node.content) ? node.content[0] : undefined
			return `${node.attrs.xmlns ?? ''}:${child?.tag ?? ''}`
		})
		while (Date.now() < deadline && !kinds().includes('unified')) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		const order = kinds()
		const at = (kind) => order.indexOf(kind)
		assert.ok(at('encrypt:count') >= 0, 'count leg fired')
		assert.ok(at('passive:active') > at('encrypt:count'), 'passive after count')
		assert.ok(at('encrypt:digest') > at('passive:active'), 'digest after passive')
		assert.ok(at('unified') > at('encrypt:digest'), 'unified session after digest')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
