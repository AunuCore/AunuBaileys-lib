// fix307-e-pairing-code.test.mjs — Batch E regression tests: the
// pairing-code channel (src/kernel/session/pairing-code.ts).
//
// HB-840: the PairingCodeManager constructor validated the options
//   object and the injected function options, but assigned
//   options.port / options.host without any guard — a missing or
//   method-less port/host passed construction and threw a raw
//   TypeError on first use (requestPairingCode: 'isRegistered' /
//   'query is not a function', no code).
// HB-547 add. 1: timeoutMs was stored raw and saveTimeoutMs only
//   finite-positive — a value above Node's 2^31-1 ms timer ceiling
//   overflowed setTimeout to ~1 ms, so a direct user's request
//   expired instantly (and a save race failed instantly).
// HB-819: a pairing-code request still IN-FLIGHT when a QR pairing
//   completed overwrote the registered credentials as its path
//   continued — success setCreds + save + pending, cancel/query-
//   failure rollbackTo the pre-request snapshot, all without ever
//   re-checking registration after the await.
// HB-841: the expiry timer fired `void expirePending(pending)`
//   with no catch — a host isRegistered()/clearTimer() that threw
//   during expiry became an unhandled rejection AND stranded the
//   provisional credentials (pending cleared first, rollback never
//   run; a throwing clearTimer left the pending state stuck).
//
// Every case must now behave as stated below, offline against fake
// port/host/clock/timers (the phase2-pairing-code harness shape).

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	MAX_PAIRING_CODE_TIMEOUT_MS,
	PairingCodeManager
} from '../dist/esm/kernel/session/pairing-code.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

// HB-795 add. 43 / HB-625 add. 22: fixture pairs are genuine key pairs (the creds boundary proves them).
const PAIR_A = generateX25519KeyPair()
const PAIR_B = generateX25519KeyPair()
const KEY32 = PAIR_A.privateKey.toString('base64')
const KEY32B = PAIR_B.privateKey.toString('base64')
const REF = Buffer.from('ref-test-01', 'utf8')

const baseCreds = () =>
	normalizeCredentials({
		identityKey: { public: PAIR_A.publicKey, private: PAIR_A.privateKey },
		noiseKey: { public: PAIR_B.publicKey, private: PAIR_B.privateKey },
		registrationId: 42
	})

const registeredCreds = () => {
	const creds = baseCreds()
	creds.me = { id: '6281234567890@s.whatsapp.net', name: 'Rig User' }
	return creds
}

const helloResponse = (ref = REF) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: ref }] }]
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Fake port + creds host + manual clock/timers around a real manager. */
const makeHarness = ({ queryImpl, saveImpl, registered = false, startCreds, timeoutMs = 60_000, saveTimeoutMs, naiveIsRegistered = false } = {}) => {
	const store = new MemoryCredsStore()
	let current = startCreds === undefined ? baseCreds() : startCreds
	let isRegistered = registered
	let isRegisteredThrows = false
	let clearTimerThrows = false
	const timers = new Map()
	const armed = []
	let timerSeq = 0
	let nowMs = 1_000_000
	const saves = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node) => (queryImpl ? queryImpl(node) : helloResponse()),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				saves.push(creds)
				if (saveImpl) {
					await saveImpl(creds)
					return
				}

				await store.save(creds)
			},
			isRegistered: () => {
				if (isRegisteredThrows) {
					throw new Error('boom-isRegistered')
				}

				// A naive host answers from a bare `me` check, the
				// way the fixr2 HB-611-addendum rig does — it does
				// NOT discount the provisional `me` this request
				// itself stages, so an isRegistered()-based gate
				// would refuse every request for such a host.
				if (naiveIsRegistered) {
					return current?.me !== undefined
				}

				return isRegistered
			}
		},
		timeoutMs,
		...(saveTimeoutMs !== undefined ? { saveTimeoutMs } : {}),
		now: () => nowMs,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			armed.push(ms)
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			if (clearTimerThrows) {
				throw new Error('boom-clearTimer')
			}

			timers.delete(id)
		}
	})
	return {
		manager,
		store,
		saves,
		timers,
		armed,
		get creds() {
			return current
		},
		setRegistered: (value) => {
			isRegistered = value
		},
		setIsRegisteredThrows: (value) => {
			isRegisteredThrows = value
		},
		setClearTimerThrows: (value) => {
			clearTimerThrows = value
		},
		completeQrPairing: async () => {
			// A QR pairing that completed elsewhere: the registered
			// credentials replace the staged provisional set in
			// memory AND in the store, and the host now reports
			// registered — exactly what finishPairing does.
			current = registeredCreds()
			isRegistered = true
			await store.save(current)
		},
		setNow: (value) => {
			nowMs = value
		},
		fireTimer: async (id) => {
			const entry = timers.get(id)
			assert.ok(entry, 'expected a live timer')
			entry.fn()
			// The timer callback is async fire-and-forget: flush the
			// microtask queue and the rollback save behind it.
			for (let i = 0; i < 5; i += 1) {
				await new Promise((resolve) => setImmediate(resolve))
			}

			await sleep(5)
		},
		pendingTimer: () => {
			for (const [id, entry] of timers) {
				if (entry.ms >= 1000) {
					return { id, ...entry }
				}
			}

			return undefined
		}
	}
}

const isSessionCode = (code) => (err) => err && err.code === `session/${code}` && !(err instanceof TypeError)

// ---- HB-840 ----------------------------------------------------------------

test('HB-840: PairingCodeManager rejects a missing or method-less port/host at construction', () => {
	const validPort = { query: async () => ({}), sendNode: () => {} }
	const validHost = { getCreds: () => undefined, setCreds: () => {}, saveCreds: async () => {}, isRegistered: () => false }
	for (const bad of [{}, { port: validPort }, { host: validHost }, { port: {}, host: validHost }, { port: validPort, host: {} }]) {
		assert.throws(() => new PairingCodeManager(bad), isSessionCode('bad-pairing-code-options'))
	}

	// A port missing one method, a host missing one method: same refusal.
	assert.throws(() => new PairingCodeManager({ port: { query: async () => ({}) }, host: validHost }), isSessionCode('bad-pairing-code-options'))
	assert.throws(
		() => new PairingCodeManager({ port: validPort, host: { getCreds: () => undefined, setCreds: () => {}, saveCreds: async () => {} } }),
		isSessionCode('bad-pairing-code-options')
	)

	// Control: a shape-valid pair constructs.
	assert.ok(new PairingCodeManager({ port: validPort, host: validHost }))
})

// ---- HB-547 add. 1 ----------------------------------------------------------

// HB-721 addendum 12: the expiry timer arms with the time
// remaining in the ref window (the provisional save already
// spent part of it), so the armed value sits just under the
// sanitized timeout rather than exactly on it. The clamp
// verdicts below judge the arm against that window.
test('HB-547 add. 1: a huge timeoutMs is clamped into the recorded range, not overflowed to ~1 ms', async () => {
	const harness = makeHarness({ timeoutMs: 3e9 })
	await harness.manager.requestPairingCode('6281234567890')
	const timer = harness.pendingTimer()
	assert.ok(timer, 'a pending timer must be armed')
	assert.ok(timer.ms <= MAX_PAIRING_CODE_TIMEOUT_MS && timer.ms > MAX_PAIRING_CODE_TIMEOUT_MS - 1000, `3e9 must clamp to the 180 s ceiling, armed ${timer.ms}`)
})

test('HB-547 add. 1: NaN/Infinity timeoutMs degrade to the default, and a huge saveTimeoutMs clamps to the Node ceiling', async () => {
	for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
		const harness = makeHarness({ timeoutMs: bad })
		await harness.manager.requestPairingCode('6281234567890')
		const timer = harness.pendingTimer()
		assert.ok(timer, 'a pending timer must be armed')
		assert.ok(timer.ms <= 120_000 && timer.ms > 119_000, `a non-finite timeout must degrade to the 120 s default, armed ${timer.ms}`)
	}

	// The save race timer is armed while the provisional save runs:
	// `armed` records every timer ms at arm time (the save timer is
	// cleared again once the save settles, so it is gone from the
	// live map by the time the request returns).
	const harness = makeHarness({ saveTimeoutMs: 3e9, saveImpl: async () => {} })
	await harness.manager.requestPairingCode('6281234567890')
	assert.ok(harness.armed.includes(2_147_483_647), `save race timer must clamp to MAX_TIMER_MS, armed: ${harness.armed.join(',')}`)
	assert.ok(!harness.armed.some((ms) => ms > 2_147_483_647), 'no timer may exceed the Node ceiling')
})

test('HB-547 add. 1 control: an in-range timeoutMs passes through unchanged', async () => {
	const harness = makeHarness({ timeoutMs: 60_000 })
	await harness.manager.requestPairingCode('6281234567890')
	const ms = harness.pendingTimer().ms
	assert.ok(ms <= 60_000 && ms > 59_000, `an in-range timeout arms its window (minus the save's share), armed ${ms}`)
})

// ---- HB-819 -----------------------------------------------------------------

test('HB-819 (S): a query answered after a QR pairing completed refuses and leaves the registered creds intact', async () => {
	let releaseQuery
	const queryGate = new Promise((resolve) => {
		releaseQuery = resolve
	})
	const harness = makeHarness({
		queryImpl: async () => {
			await queryGate
			return helloResponse()
		}
	})
	const request = harness.manager.requestPairingCode('6281234567890')
	// The QR pairing completes while the query is in flight.
	await harness.completeQrPairing()
	releaseQuery()
	await assert.rejects(request, isSessionCode('pairing-conflict'))
	assert.equal(harness.creds.me.id, '6281234567890@s.whatsapp.net', 'memory creds must stay registered')
	assert.equal(harness.creds.pairingCode, undefined, 'no provisional marker may survive on the registered creds')
	const stored = await harness.store.load()
	assert.equal(stored.me.id, '6281234567890@s.whatsapp.net', 'the store must stay registered')
	assert.equal(stored.pairingCode, undefined)
	assert.equal(harness.manager.hasPendingPairing, false, 'no pending state may be created')
})

test('HB-819 (C): cancelling after a QR pairing completed does not roll the registered creds back', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('6281234567890')
	assert.equal(harness.manager.hasPendingPairing, true)
	await harness.completeQrPairing()
	assert.equal(await harness.manager.cancelPairingCode(), true)
	assert.equal(harness.creds.me.id, '6281234567890@s.whatsapp.net')
	assert.equal(harness.creds.pairingCode, undefined)
	const stored = await harness.store.load()
	assert.equal(stored.me.id, '6281234567890@s.whatsapp.net')
})

test('HB-819 (R): a query failure after a QR pairing completed does not roll the registered creds back', async () => {
	let releaseQuery
	const queryGate = new Promise((resolve) => {
		releaseQuery = resolve
	})
	const harness = makeHarness({
		queryImpl: async () => {
			await queryGate
			throw new Error('rig transport dropped')
		}
	})
	const request = harness.manager.requestPairingCode('6281234567890')
	await harness.completeQrPairing()
	releaseQuery()
	// HB-676 addendum 109: a raw port.query failure no longer
	// escapes verbatim — it takes the structured
	// session/pairing-query-failed verdict, with the rig's
	// failure text carried in the message.
	await assert.rejects(
		request,
		(err) => isSessionCode('pairing-query-failed')(err) && err.message.includes('rig transport dropped')
	)
	assert.equal(harness.creds.me.id, '6281234567890@s.whatsapp.net')
	const stored = await harness.store.load()
	assert.equal(stored.me.id, '6281234567890@s.whatsapp.net')
})

test('HB-819 (N): a naive host (bare me check) can still request a code — the staged provisional me is not a registration', async () => {
	const harness = makeHarness({ naiveIsRegistered: true })
	const code = await harness.manager.requestPairingCode('6281234567890')
	assert.equal(code, harness.manager.pendingCode)
	assert.equal(harness.manager.hasPendingPairing, true)
	assert.equal(await harness.manager.cancelPairingCode(), true)
})

test('HB-819 (N2): a naive host still refuses when a QR pairing really completed mid-query', async () => {
	let releaseQuery
	const queryGate = new Promise((resolve) => {
		releaseQuery = resolve
	})
	const harness = makeHarness({
		naiveIsRegistered: true,
		queryImpl: async () => {
			await queryGate
			return helloResponse()
		}
	})
	const request = harness.manager.requestPairingCode('6281234567890')
	await harness.completeQrPairing()
	releaseQuery()
	await assert.rejects(request, isSessionCode('pairing-conflict'))
	assert.equal(harness.creds.me.id, '6281234567890@s.whatsapp.net')
	assert.equal(harness.manager.hasPendingPairing, false)
})

test('HB-819 control: without an intervening registration the request still completes and the cancel rollback still works', async () => {
	const harness = makeHarness()
	const code = await harness.manager.requestPairingCode('6281234567890')
	assert.equal(code, harness.manager.pendingCode)
	assert.equal(harness.manager.hasPendingPairing, true)
	assert.equal(harness.creds.pairingCodeRef !== undefined, true)
	assert.equal(await harness.manager.cancelPairingCode(), true)
	assert.equal(harness.creds.pairingCode, undefined, 'cancel must roll the provisional creds back')
	assert.equal(harness.manager.hasPendingPairing, false)
})

// ---- HB-841 -----------------------------------------------------------------

test('HB-841: an isRegistered() that throws at expiry still rolls back and never rejects unhandled', async () => {
	const rejections = []
	const onRejection = (err) => rejections.push(err)
	process.on('unhandledRejection', onRejection)
	try {
		const harness = makeHarness()
		await harness.manager.requestPairingCode('6281234567890')
		const timer = harness.pendingTimer()
		assert.ok(timer)
		// The registration probe throws exactly at expiry time.
		harness.setIsRegisteredThrows(true)
		await harness.fireTimer(timer.id)
		assert.equal(harness.manager.hasPendingPairing, false, 'the pending state must be cleared')
		assert.equal(harness.creds.pairingCode, undefined, 'the provisional creds must be rolled back')
		assert.equal(harness.creds.me, undefined, 'the rollback restores the pre-request snapshot')
		const stored = await harness.store.load()
		assert.equal(stored.pairingCode, undefined, 'the rollback save must land')
		assert.equal(rejections.length, 0, `expiry must not surface an unhandled rejection, got ${rejections.length}`)
	} finally {
		process.off('unhandledRejection', onRejection)
	}
})

test('HB-841: a clearTimer() that throws at expiry still clears the pending state and rolls back', async () => {
	const rejections = []
	const onRejection = (err) => rejections.push(err)
	process.on('unhandledRejection', onRejection)
	try {
		const harness = makeHarness()
		await harness.manager.requestPairingCode('6281234567890')
		const timer = harness.pendingTimer()
		assert.ok(timer)
		// The injected clearTimer throws for the pending timer.
		harness.setClearTimerThrows(true)
		await harness.fireTimer(timer.id)
		assert.equal(harness.manager.hasPendingPairing, false, 'the pending state must be cleared despite the throwing clearTimer')
		assert.equal(harness.creds.pairingCode, undefined, 'the provisional creds must be rolled back')
		assert.equal(rejections.length, 0, `expiry must not surface an unhandled rejection, got ${rejections.length}`)
	} finally {
		process.off('unhandledRejection', onRejection)
	}
})

test('HB-841 control: a healthy expiry clears the pending state and rolls back', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('6281234567890')
	const timer = harness.pendingTimer()
	assert.ok(timer)
	await harness.fireTimer(timer.id)
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.equal(harness.creds.pairingCode, undefined)
})
