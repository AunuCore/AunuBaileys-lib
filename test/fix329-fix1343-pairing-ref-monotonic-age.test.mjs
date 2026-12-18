// fix329-fix1343 — HB-1061 addendum 13: the pairing
// ref age was measured on the wall clock, so a wall
// correction forward refused a live ref as stale
// and one backward refused it as negative-age,
// while the pending timer still held the pairing
// open. The ref age now measures monotonic time
// from issuance; the pending timer stays the expiry
// authority.

import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'

import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}
const PCM_REF = Buffer.from('ref-3007-01', 'utf8')
const pcmHelloResponse = () => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [
		{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: PCM_REF }] }
	]
})
const primaryHello = () => ({
	tag: 'notification',
	attrs: {},
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'primary_hello' },
			content: [{ tag: 'ref', attrs: {}, content: PCM_REF }]
		}
	]
})

const makePcm = ({ clock, queryImpl }) => {
	const store = new MemoryCredsStore()
	let current = normalizeCredentials({ identityKey: genuineB64Pair(), noiseKey: genuineB64Pair(), registrationId: 42 })
	const timers = new Map()
	let timerSeq = 0
	const sent = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node) => queryImpl(node),
			sendNode: (node) => { sent.push(node) }
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => { current = creds },
			saveCreds: async (creds) => { await store.save(creds) },
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		now: () => clock.t,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => { timers.delete(id) }
	})
	return { manager, sent, timers }
}

test('HB-1061 add. 13: a wall jump forward does not refuse a live ref', async () => {
	const clock = { t: 1_000_000 }
	const rig = makePcm({ clock, queryImpl: () => pcmHelloResponse() })
	try {
		await rig.manager.requestPairingCode('628123456789', 'ABCD1234')
		clock.t += 300_000
		const accepted = rig.manager.handleLinkCodeNotification(primaryHello())
		await flush()
		assert.equal(accepted, true, 'the primary_hello is accepted despite the forward jump')
		assert.ok(rig.sent.length >= 1, 'the companion finish was sent')
	} finally {
		await rig.manager.dispose()
	}
})

test('HB-1061 add. 13: a wall jump backward does not refuse a live ref', async () => {
	const clock = { t: 1_000_000 }
	const rig = makePcm({ clock, queryImpl: () => pcmHelloResponse() })
	try {
		await rig.manager.requestPairingCode('628123456789', 'ABCD1234')
		clock.t -= 60_000
		const accepted = rig.manager.handleLinkCodeNotification(primaryHello())
		await flush()
		assert.equal(accepted, true, 'the primary_hello is accepted despite the backward jump')
		assert.ok(rig.sent.length >= 1, 'the companion finish was sent')
	} finally {
		await rig.manager.dispose()
	}
})

test('HB-1061 add. 13: a genuinely expired pending still refuses the notification', async () => {
	const clock = { t: 1_000_000 }
	const rig = makePcm({ clock, queryImpl: () => pcmHelloResponse() })
	try {
		await rig.manager.requestPairingCode('628123456789', 'ABCD1234')
		for (const { fn } of [...rig.timers.values()]) {
			fn()
		}
		await flush()
		await flush()
		const accepted = rig.manager.handleLinkCodeNotification(primaryHello())
		assert.equal(accepted, false, 'no pending pairing means no acceptance')
	} finally {
		await rig.manager.dispose()
	}
})
