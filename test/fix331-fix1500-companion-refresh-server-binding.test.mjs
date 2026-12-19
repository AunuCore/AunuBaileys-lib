// fix1500 — HB-974 addendum 75: a companion_reg_refresh
// notification from a peer JID rotated the advSecretKey
// and re-issued the QR — a chat peer could invalidate
// the QR the user was scanning, repeatedly. The
// rotation now takes the server binding its
// pair-success sibling always had.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const refreshNode = (from, id) => ({
	tag: 'notification',
	attrs: { type: 'companion_reg_refresh', from, id },
	content: [{ tag: 'companion_reg_refresh', attrs: {}, content: [] }]
})

test('peer companion_reg_refresh does not rotate; server refresh does', async () => {
	const rig = await startFakeServer({})
	const client = createClient({ url: rig.url, certRootPublicKey: rig.rootPublicKey, certRootSerial: 0, reconnect: { enabled: false } })
	const qrs = []
	client.events.on('qr', (p) => qrs.push(p.value))
	try {
		await client.connect()
		await sleep(50)
		assert.equal(client.session.state(), 'awaiting-scan')
		rig.sendNode({
			tag: 'iq',
			attrs: { type: 'set', xmlns: 'md', id: 'pd1', from: 's.whatsapp.net' },
			content: [{ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: 'REF331TOKEN' }] }]
		})
		await sleep(80)
		assert.equal(qrs.length >= 1, true)
		const before = qrs.length
		const advOf = (v) => (v ? v.split('#')[1].split(',')[3] : '-')
		const advBefore = advOf(qrs[qrs.length - 1])

		rig.sendNode(refreshNode('628999888777@s.whatsapp.net', 'n1'))
		await sleep(80)
		assert.equal(qrs.length, before, 'a peer refresh must not re-issue the QR')
		assert.equal(advOf(qrs[qrs.length - 1]), advBefore)

		rig.sendNode(refreshNode('s.whatsapp.net', 'n2'))
		await sleep(80)
		assert.equal(qrs.length > before, true, 'a server refresh still rotates')
		assert.notEqual(advOf(qrs[qrs.length - 1]), advBefore)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
