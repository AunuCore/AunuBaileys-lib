// fix310-1683-qr-adv-save-timeout-verdict.test.mjs
// HB-1050 addendum 6 (fix1683, batch 3.1.0 item 15): the QR
// advSecretKey mint/rotation rejection handlers closed the
// pairing attempt with 500 'qr-adv-unpersisted' for every
// updateSessionCreds rejection, including
// 'session/creds-save-timeout' — the unknown-outcome verdict
// the creds path itself treats as undecided (HB-924 / HB-1050
// addendum 2). A slow-but-healthy store landing after the bound
// burned the attempt although the secret stood persisted. The
// handlers now let the late verdict decide: a late landing
// issues/re-renders the QR in the same chain generation, a
// real late failure still closes 500.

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

const refreshStanza = (id) => ({
	tag: 'notification',
	attrs: { type: 'companion_reg_refresh', from: '@s.whatsapp.net', id },
	content: [{ tag: 'companion_reg_refresh', attrs: {} }]
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return true
		await sleep(5)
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
			if (Date.now() > deadline) throw err
			await sleep(20)
		}
	}
}

const advOf = (qr) => qr.split('#')[1].split(',')[3]
const storeAdvB64 = async (store) => {
	const stored = await store.load()
	return stored?.advSecretKey ? Buffer.from(stored.advSecretKey).toString('base64') : undefined
}

class SlowStore {
	constructor() {
		this.inner = new MemoryCredsStore()
		this.saveDelayMs = 0
		this.failSave = false
	}

	async load() {
		return this.inner.load()
	}

	async save(creds) {
		if (this.saveDelayMs > 0) await sleep(this.saveDelayMs)
		if (this.failSave) throw new Error('store down')
		return this.inner.save(creds)
	}

	async loadPairingWindow() {
		return this.inner.loadPairingWindow?.()
	}

	async savePairingWindow(window) {
		return this.inner.savePairingWindow?.(window)
	}
}

const makeCreds = (withAdv) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		...(withAdv ? { advSecretKey: Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 256)) } : {})
	}
}

const makeClient = async (store, withAdv) => {
	const rig = await startFakeServer({ script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined) })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		initialCreds: makeCreds(withAdv),
		qrTimeoutMs: 5000,
		credsLoadTimeoutMs: 60,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	const qrs = []
	const closes = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	client.events.on('close', (payload) => closes.push(payload))
	return { rig, client, qrs, closes }
}

test('HB-1050 addendum 6: a mint save landing after the bound issues the QR instead of burning the attempt', async () => {
	const store = new SlowStore()
	store.saveDelayMs = 300
	const { rig, client, qrs, closes } = await makeClient(store, false)
	try {
		await client.connect()
		await pushNode(rig, pairDeviceStanza('M1', ['ref-mint-1', 'ref-mint-2']))
		await waitFor(() => qrs.length >= 1 || closes.length >= 1, 'mint verdict')
		await sleep(300)
		assert.equal(closes.length, 0, 'treatment: no 500 close for a save that landed late')
		assert.ok(qrs.length >= 1, 'treatment: the QR issues in the same attempt once the mint lands')
		const adv = await storeAdvB64(store)
		assert.ok(adv !== undefined, 'treatment: the minted secret stands persisted')
		assert.equal(advOf(qrs.at(-1)), adv, 'treatment: the issued QR carries the persisted secret')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1050 addendum 6: a rotation save landing after the bound re-renders instead of burning the attempt', async () => {
	const store = new SlowStore()
	const { rig, client, qrs, closes } = await makeClient(store, true)
	try {
		await client.connect()
		await pushNode(rig, pairDeviceStanza('R1', ['ref-refresh-1']))
		await waitFor(() => qrs.length >= 1, 'initial qr')
		const advBefore = advOf(qrs[0])
		store.saveDelayMs = 300
		await pushNode(rig, refreshStanza('refresh-1'))
		await waitFor(() => qrs.length >= 2 || closes.length >= 1, 'refresh verdict')
		await sleep(300)
		assert.equal(closes.length, 0, 'treatment: no 500 close for a rotation that landed late')
		assert.ok(qrs.length >= 2, 'treatment: the QR re-renders under the rotated secret')
		const adv = await storeAdvB64(store)
		assert.ok(adv !== undefined && adv !== advBefore, 'treatment: the rotated secret stands persisted')
		assert.equal(advOf(qrs.at(-1)), adv, 'treatment: the re-rendered QR carries the persisted rotation')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1050 addendum 6: a real save failure still closes 500 qr-adv-unpersisted', async () => {
	const store = new SlowStore()
	store.failSave = true
	const { rig, client, qrs, closes } = await makeClient(store, false)
	try {
		await client.connect()
		await pushNode(rig, pairDeviceStanza('F1', ['ref-fail-1']))
		await waitFor(() => closes.length >= 1, 'failure verdict')
		assert.equal(qrs.length, 0, 'control: no QR issues over an unpersisted secret')
		assert.equal(`${closes[0].code}/${closes[0].reason}`, '500/qr-adv-unpersisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1050 addendum 6: a late real failure after a save timeout still closes 500', async () => {
	const store = new SlowStore()
	store.saveDelayMs = 300
	store.failSave = true
	const { rig, client, qrs, closes } = await makeClient(store, false)
	try {
		await client.connect()
		await pushNode(rig, pairDeviceStanza('L1', ['ref-late-fail-1']))
		await waitFor(() => closes.length >= 1, 'late failure verdict')
		assert.equal(qrs.length, 0, 'treatment: no QR issues when the late verdict is a real failure')
		assert.equal(`${closes[0].code}/${closes[0].reason}`, '500/qr-adv-unpersisted')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
