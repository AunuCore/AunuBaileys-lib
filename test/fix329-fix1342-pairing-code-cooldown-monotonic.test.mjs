// fix329-fix1342 — HB-1061 addendum 12: the pairing
// code rate-limit cooldown deadline was a wall-clock
// instant, so a wall correction forward killed the
// cooldown instantly (the gate asked the server
// again inside its own retry_after) and one backward
// stretched the refusal past the reported
// retryAfterMs. The deadline now measures monotonic
// time; a failing clock read still refuses locally.

import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'

import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}
const pcm429Response = (retryAfterMs) => ({
	tag: 'iq',
	attrs: { type: 'error' },
	content: [{ tag: 'error', attrs: { code: '429', retry_after_ms: String(retryAfterMs) } }]
})

const makePcm = ({ clock, queryImpl, realClock = false }) => {
	const store = new MemoryCredsStore()
	let current = normalizeCredentials({ identityKey: genuineB64Pair(), noiseKey: genuineB64Pair(), registrationId: 42 })
	const timers = new Map()
	let timerSeq = 0
	let queryCalls = 0
	const manager = new PairingCodeManager({
		port: {
			query: async (node) => {
				queryCalls += 1
				return queryImpl(node, queryCalls)
			},
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => { current = creds },
			saveCreds: async (creds) => { await store.save(creds) },
			isRegistered: () => false
		},
		timeoutMs: 60_000,
		...(realClock ? {} : { now: () => clock.t }),
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => { timers.delete(id) }
	})
	return { manager, timers, get queryCalls() { return queryCalls } }
}

const attemptRequest = async (manager) => {
	try {
		await manager.requestPairingCode('628123456789', 'ABCD1234')
		return { ok: true }
	} catch (err) {
		return { ok: false, code: err.code ?? 'unknown', retryAfterMs: err.retryAfterMs }
	}
}

test('HB-1061 add. 12: a wall jump forward does not kill the cooldown early', async () => {
	const clock = { t: 1_000_000 }
	const rig = makePcm({ clock, queryImpl: () => pcm429Response(60_000) })
	try {
		const first = await attemptRequest(rig.manager)
		assert.equal(first.ok, false)
		clock.t += 120_000
		const second = await attemptRequest(rig.manager)
		assert.equal(second.ok, false, 'the gate still refuses locally after the jump')
		assert.equal(rig.queryCalls, 1, 'the server was not asked again inside its retry_after')
	} finally {
		await rig.manager.dispose()
	}
})

test('HB-1061 add. 12: a wall jump backward does not stretch the reported retryAfterMs', async () => {
	const clock = { t: 1_000_000 }
	const rig = makePcm({ clock, queryImpl: () => pcm429Response(60_000) })
	try {
		await attemptRequest(rig.manager)
		clock.t -= 120_000
		const second = await attemptRequest(rig.manager)
		assert.equal(second.ok, false)
		assert.ok(second.retryAfterMs !== undefined && second.retryAfterMs <= 60_000, `the reported retryAfterMs stays within the server window (got ${second.retryAfterMs})`)
		assert.equal(rig.queryCalls, 1)
	} finally {
		await rig.manager.dispose()
	}
})

test('HB-1061 add. 12: the cooldown still expires on real elapsed time', async () => {
	const rig = makePcm({ realClock: true, queryImpl: () => pcm429Response(300) })
	try {
		await attemptRequest(rig.manager)
		const inside = await attemptRequest(rig.manager)
		assert.equal(inside.ok, false, 'inside the cooldown the gate refuses locally')
		assert.equal(rig.queryCalls, 1)
		await sleep(350)
		await attemptRequest(rig.manager)
		assert.equal(rig.queryCalls, 2, 'after real expiry the server is asked again')
	} finally {
		await rig.manager.dispose()
	}
})
