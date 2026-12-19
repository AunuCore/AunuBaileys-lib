// fix332-fix1667-adv-refresh-generation-guard —
// HB-1033 addendum 5 (batch 3.0.32 item 99): the
// companion-reg-refresh rotation judged only `ended`
// when its creds save settled — a rotation save
// settling after its chain was stopped and a
// successor attempt started closed the healthy
// successor with the dead attempt's 500
// qr-adv-unpersisted (or re-rendered under its
// chain). Both settle branches now judge the chain
// generation captured at rotation start, like the
// emitNextQr mint: a superseded rotation settles
// silently.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

const replyIq = (node) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] })

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [
		{
			tag: 'pair-device',
			attrs: {},
			content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') }))
		}
	]
})

const refreshStanza = () => ({
	tag: 'notification',
	attrs: { type: 'companion_reg_refresh', from: '@s.whatsapp.net', id: 'refresh-1' },
	content: [{ tag: 'companion_reg_refresh', attrs: {} }]
})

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

			await sleep(20)
		}
	}
}

// A creds store whose next save can be gated and then
// failed on demand — the rotation save under test.
class GatedCredsStore extends MemoryCredsStore {
	constructor() {
		super()
		this.gate = undefined
		this.releaseGate = undefined
		this.saveCalls = 0
	}
	armGate() {
		this.gate = new Promise((resolve) => {
			this.releaseGate = resolve
		})
	}
	async save(creds) {
		this.saveCalls += 1
		if (this.gate !== undefined) {
			const gate = this.gate
			this.gate = undefined
			await gate
			throw new Error('the creds store write failed')
		}
		return super.save(creds)
	}
}

test('a superseded rotation save failure does not close the successor attempt', async () => {
	await withKeepalive(async () => {
		const rig = await startFakeServer({
			script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
		})
		const store = new GatedCredsStore()
		const client = createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			credsStore: store,
			qrTimeoutMs: 5000
		})
		const closes = []
		client.events.on('close', (info) => closes.push(info))
		const qrs = []
		client.events.on('qr', (payload) => qrs.push(payload))
		try {
			await client.connect()
			await pushNode(rig, pairDeviceStanza('pd-1', ['ref-one', 'ref-two']))
			await waitFor(() => qrs.length >= 1, 'the first QR')

			// The refresh starts a rotation whose save
			// gates; while it is in flight the server
			// drops the connection and a successor
			// attempt starts its own chain.
			store.armGate()
			const savesBefore = store.saveCalls
			await pushNode(rig, refreshStanza())
			await waitFor(() => store.saveCalls > savesBefore, 'the rotation save to start')
			rig.connections.at(-1).close()
			await waitFor(() => rig.connections.length >= 2, 'the successor connection')
			await pushNode(rig, pairDeviceStanza('pd-2', ['ref-three', 'ref-four']))
			await waitFor(() => qrs.some((qr) => qr.value.includes('#ref-three,')), 'the successor QR')

			// The dead attempt's rotation save now fails:
			// the successor must survive it.
			store.releaseGate()
			await sleep(400)
			assert.equal(rig.connections.length, 2, 'no third connection: the successor was not closed')
			assert.ok(!closes.some((info) => info.reason === 'qr-adv-unpersisted'), 'no stale 500 close')
			assert.equal(client.session.state(), 'awaiting-scan')
		} finally {
			store.releaseGate?.()
			await client.end().catch(() => {})
			await rig.close()
		}
	})
})

test('control: a rotation save failure on the live chain still ends the attempt with 500', async () => {
	await withKeepalive(async () => {
		const rig = await startFakeServer({
			script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
		})
		const store = new GatedCredsStore()
		const client = createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			credsStore: store,
			qrTimeoutMs: 5000,
			reconnect: { enabled: false }
		})
		const closes = []
		client.events.on('close', (info) => closes.push(info))
		const qrs = []
		client.events.on('qr', (payload) => qrs.push(payload))
		try {
			await client.connect()
			await pushNode(rig, pairDeviceStanza('pd-1', ['ref-one', 'ref-two']))
			await waitFor(() => qrs.length >= 1, 'the first QR')
			store.armGate()
			const savesBefore = store.saveCalls
			await pushNode(rig, refreshStanza())
			await waitFor(() => store.saveCalls > savesBefore, 'the rotation save to start')
			store.releaseGate()
			await waitFor(() => closes.length >= 1, 'the 500 close')
			assert.equal(closes[0].code, 500)
			assert.equal(closes[0].reason, 'qr-adv-unpersisted')
		} finally {
			store.releaseGate?.()
			await client.end().catch(() => {})
			await rig.close()
		}
	})
})
