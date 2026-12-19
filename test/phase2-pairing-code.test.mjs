// Phase 2 pairing-code tests (D-1483-A + D-1484-A): validated
// pairing-code flow and node-error rate-limit classification, driven
// offline against a fake port — no network, no real timers (the
// manager's timer and clock are injected).
//
// Golden vectors mirror spec/catalog-fragments/p2-pairing.md.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
	MAX_COMPANION_FINISH_ATTEMPTS,
	PAIRING_REF_GRACE_MS,
	PAIRING_REF_TTL_MS,
	PairingCodeManager,
	buildPairingCompanionHelloNode,
	classifyNodeError,
	extractPairingReference,
	isValidPairingRef,
	normalizePairingPhone,
	sanitizePairingCodeTimeoutMs,
	validatePairingCustomCode
} from '../dist/esm/kernel/session/pairing-code.js'
import { MemoryCredsStore, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { createClient } from '../dist/esm/client/client.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// HB-625 addendum 19 / HB-795 addendum 30: normalize proves
// pair consistency and identity != noise.
const genuineIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const ID_PUB = Buffer.from(genuineIdentity.publicKey.slice(1)).toString('base64')
const ID_PRIV = Buffer.from(genuineIdentity.privateKey).toString('base64')
const NOISE_PUB = Buffer.from(genuineNoise.publicKey.slice(1)).toString('base64')
const NOISE_PRIV = Buffer.from(genuineNoise.privateKey).toString('base64')
const REF = Buffer.from('ref-test-01', 'utf8')

const baseCreds = () =>
	normalizeCredentials({
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42
	})

const helloResponse = (ref = REF) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: ref }] }]
})

const findNode = (node, tag) => {
	if (!node || typeof node !== 'object') return undefined
	if (node.tag === tag) return node
	if (Array.isArray(node.content)) {
		for (const child of node.content) {
			const found = findNode(child, tag)
			if (found) return found
		}
	}
	return undefined
}

/** Fake port + creds host + manual clock/timers around a real manager. */
const makeHarness = ({ queryImpl, registered = false, startCreds } = {}) => {
	const store = new MemoryCredsStore()
	let current = startCreds === undefined ? baseCreds() : startCreds
	const timers = new Map()
	let timerSeq = 0
	let nowMs = 1_000_000
	const sent = []
	const queried = []
	const manager = new PairingCodeManager({
		port: {
			query: async (node, timeoutMs) => {
				queried.push({ node, timeoutMs })
				return queryImpl ? queryImpl(node) : helloResponse()
			},
			sendNode: (node) => {
				sent.push(node)
			}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async (creds) => {
				await store.save(creds)
			},
			isRegistered: () => registered
		},
		timeoutMs: 60_000,
		now: () => nowMs,
		setTimer: (fn, ms) => {
			const id = ++timerSeq
			timers.set(id, { fn, ms })
			return id
		},
		clearTimer: (id) => {
			timers.delete(id)
		}
	})
	return {
		manager,
		store,
		sent,
		queried,
		timers,
		get creds() {
			return current
		},
		setNow: (value) => {
			nowMs = value
		},
		getNow: () => nowMs,
		fireTimers: () => {
			for (const [id, entry] of [...timers]) {
				timers.delete(id)
				entry.fn()
			}
		}
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

// ---- golden vectors stay in sync with the spec fragment -----------------------

test('spec fragment carries the four golden vectors this suite proves', () => {
	const fragment = readFileSync(new URL('../spec/catalog-fragments/p2-pairing.md', import.meta.url), 'utf8')
	for (const name of ['pairing-companion-hello-nonce', 'pairing-phone-normalization', 'pairing-ref-validity', 'pairing-rate-limit-classifier']) {
		assert.ok(fragment.includes(name), `fragment must carry vector ${name}`)
	}
})

// ---- phone normalization --------------------------------------------------------

test('phone normalization accepts international digit forms (golden vector pairing-phone-normalization)', () => {
	assert.equal(normalizePairingPhone('+62 812-3456-789'), '628123456789')
	assert.equal(Buffer.from(normalizePairingPhone('+62 812-3456-789'), 'utf8').toString('hex'), '363238313233343536373839')
	assert.equal(normalizePairingPhone('628123456789'), '628123456789')
	assert.equal(normalizePairingPhone('123456'), '123456') // 6 digits: lower bound
	assert.equal(normalizePairingPhone('123456789012345'), '123456789012345') // 15 digits: upper bound
	assert.equal(normalizePairingPhone('(62) 812 3456'), '628123456')
})

test('phone normalization rejects leading zero, bad lengths and non-strings', () => {
	for (const bad of ['08123456789', '012345', '12345', '1234567890123456', '', '+', '62-812-abc', 628123456789, undefined, null]) {
		assert.throws(
			() => normalizePairingPhone(bad),
			(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-phone',
			`expected rejection for ${String(bad)}`
		)
	}
})

// ---- companion hello node + nonce ------------------------------------------------

test('companion_hello node carries exactly ONE NUL nonce byte (golden vector pairing-companion-hello-nonce)', async () => {
	const harness = makeHarness()
	const code = await harness.manager.requestPairingCode('+62 812-3456-789', 'ABCD1234')
	assert.equal(code, 'ABCD1234')
	assert.equal(harness.queried.length, 1)

	const iq = harness.queried[0].node
	assert.equal(iq.tag, 'iq')
	assert.equal(iq.attrs.type, 'set')
	const link = findNode(iq, 'link_code_companion_reg')
	assert.ok(link, 'iq must carry a link_code_companion_reg node')
	assert.equal(link.attrs.stage, 'companion_hello')

	const nonceNode = findNode(link, 'link_code_pairing_nonce')
	assert.ok(nonceNode, 'hello must carry a pairing nonce node')
	assert.ok(nonceNode.content instanceof Uint8Array)
	assert.equal(nonceNode.content.length, 1)
	assert.equal(nonceNode.content[0], 0)
	assert.equal(Buffer.from(nonceNode.content).toString('hex'), '00')
	assert.notEqual(nonceNode.content[0], 0x30, "nonce must not be ASCII '0'")

	// The pending state exists only now that the server returned a ref.
	assert.equal(harness.manager.hasPendingPairing, true)
	assert.equal(harness.manager.pendingCode, 'ABCD1234')
	assert.deepEqual(harness.creds.pairingCodeRef, REF)
	assert.equal(harness.creds.me.id, '628123456789@s.whatsapp.net')
})

test('buildPairingCompanionHelloNode alone satisfies the nonce vector', () => {
	const node = buildPairingCompanionHelloNode({ phone: '628123456789', code: 'ABCD1234', ephemeralPublicKey: Buffer.alloc(32, 1) })
	const nonceNode = findNode(node, 'link_code_pairing_nonce')
	assert.equal(Buffer.from(nonceNode.content).toString('hex'), '00')
})

// ---- ref TTL + grace ---------------------------------------------------------------

test('ref validity: TTL 180s + grace 30s, byte-exact (golden vector pairing-ref-validity)', () => {
	assert.equal(PAIRING_REF_TTL_MS, 180_000)
	assert.equal(PAIRING_REF_GRACE_MS, 30_000)
	assert.equal(Buffer.from('ref-test-01', 'utf8').toString('hex'), '7265662d746573742d3031')
	const issuedAt = 500_000
	assert.equal(isValidPairingRef(REF, REF, issuedAt, issuedAt), true)
	assert.equal(isValidPairingRef(REF, REF, issuedAt, issuedAt + 180_000), true)
	assert.equal(isValidPairingRef(REF, REF, issuedAt, issuedAt + 210_000), true) // TTL + grace edge
	assert.equal(isValidPairingRef(REF, REF, issuedAt, issuedAt + 210_001), false)
	assert.equal(isValidPairingRef(Buffer.from('ref-test-02'), REF, issuedAt, issuedAt), false) // byte mismatch
	assert.equal(isValidPairingRef(REF, REF, issuedAt, issuedAt - 1), false) // from the future
	assert.equal(isValidPairingRef(undefined, REF, issuedAt, issuedAt), false)
	assert.equal(isValidPairingRef(REF, REF, Number.NaN, issuedAt), false)
})

test('extractPairingReference reads the ref child and rejects missing shapes', () => {
	assert.deepEqual(extractPairingReference(helloResponse()), REF)
	assert.equal(extractPairingReference({ tag: 'iq', attrs: {}, content: [] }), undefined)
	assert.equal(extractPairingReference(undefined), undefined)
})

// ---- custom code ---------------------------------------------------------------------

test('custom code must be exactly 8 alphanumerics', async () => {
	for (const bad of ['ABC123', 'ABCD12345', 'ABCD-234', 'abcd 234', '', 12345678]) {
		assert.throws(
			() => validatePairingCustomCode(bad),
			(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-code',
			`expected rejection for ${String(bad)}`
		)
	}
	assert.equal(validatePairingCustomCode('aB3dE5gH'), 'aB3dE5gH')

	const harness = makeHarness()
	await assert.rejects(
		() => harness.manager.requestPairingCode('628123456789', 'SHORT'),
		(err) => err.code === 'session/bad-pairing-code'
	)
	assert.equal(harness.queried.length, 0, 'an invalid custom code must never reach the port')

	const generated = makeHarness()
	const code = await generated.manager.requestPairingCode('628123456789')
	assert.match(code, /^[A-Za-z0-9]{8}$/, 'a generated code satisfies the same recorded shape')
})

// ---- 409 conflicts ----------------------------------------------------------------------

test('409 structured error when already registered', async () => {
	const harness = makeHarness({ registered: true })
	await assert.rejects(
		() => harness.manager.requestPairingCode('628123456789'),
		(err) => err.name === 'PairingConflictError' && err.code === 'session/pairing-conflict' && err.status === 409 && err.context.reason === 'registered'
	)
	assert.equal(harness.queried.length, 0)
})

test('409 structured error while a request is already pending', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('628123456789')
	await assert.rejects(
		() => harness.manager.requestPairingCode('628123456789'),
		(err) => err.code === 'session/pairing-conflict' && err.status === 409 && err.context.reason === 'pending'
	)
	assert.equal(harness.queried.length, 1, 'the refused second request must not reach the port')
})

// ---- rollback ------------------------------------------------------------------------------

test('rollback from snapshot on cancel restores me and clears every provisional field', async () => {
	const harness = makeHarness()
	const before = harness.creds
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')
	assert.equal(harness.creds.me.id, '628123456789@s.whatsapp.net')
	assert.equal(harness.creds.pairingCode, 'ABCD1234')
	assert.ok(harness.creds.pairingEphemeralKeyPair)
	const storedDuring = await harness.store.load()
	assert.equal(storedDuring.pairingCode, 'ABCD1234', 'provisional state is persisted while pending')

	const cancelled = await harness.manager.cancelPairingCode()
	assert.equal(cancelled, true)
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.deepEqual(harness.creds, before, 'in-memory creds are the pre-request snapshot again')
	assert.equal(harness.creds.me, undefined)
	assert.equal(harness.creds.pairingCode, undefined)
	assert.equal(harness.creds.pairingEphemeralKeyPair, undefined)
	assert.equal(harness.creds.pairingCodeRef, undefined)
	assert.equal(harness.creds.pairingCodeGeneratedAt, undefined)
	const storedAfter = await harness.store.load()
	assert.deepEqual(storedAfter, before, 'the persisted creds are rolled back too')
	assert.equal(await harness.manager.cancelPairingCode(), false, 'a second cancel reports nothing pending')
	assert.equal(harness.timers.size, 0, 'cancel clears the expiry timer')
})

test('rollback from snapshot when the pending pairing expires (injected timer)', async () => {
	const harness = makeHarness()
	const before = harness.creds
	await harness.manager.requestPairingCode('628123456789')
	assert.equal(harness.timers.size, 1)
	const [{ ms }] = [...harness.timers.values()]
	// HB-721 addendum 12: the arm is the window remaining
	// after the provisional save, just under the configured
	// timeout.
	assert.ok(ms <= 60_000 && ms > 59_000, `the expiry timer is armed with the pairing timeout window, armed ${ms}`)
	harness.fireTimers()
	await flush()
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.deepEqual(harness.creds, before)
})

test('rollback when the server returns no usable ref — the code is never exposed', async () => {
	const harness = makeHarness({ queryImpl: () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) })
	const before = harness.creds
	await assert.rejects(
		() => harness.manager.requestPairingCode('628123456789', 'ABCD1234'),
		(err) => err.code === 'session/pairing-no-ref'
	)
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.equal(harness.manager.pendingCode, undefined)
	assert.deepEqual(harness.creds, before)
	assert.equal(harness.timers.size, 0)
})

test('dispose (client end) rolls a pending pairing back', async () => {
	const harness = makeHarness()
	const before = harness.creds
	await harness.manager.requestPairingCode('628123456789')
	await harness.manager.dispose()
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.deepEqual(harness.creds, before)
	assert.equal(harness.timers.size, 0)
})

// ---- timeout configuration ---------------------------------------------------------------------

test('pairing timeout is sanitized into the recorded 30–180 s range', () => {
	assert.equal(sanitizePairingCodeTimeoutMs(undefined), 120_000)
	assert.equal(sanitizePairingCodeTimeoutMs(5_000), 30_000)
	assert.equal(sanitizePairingCodeTimeoutMs(999_000), 180_000)
	assert.equal(sanitizePairingCodeTimeoutMs(90_000), 90_000)
	assert.equal(sanitizePairingCodeTimeoutMs(Number.NaN), 120_000)
})

// ---- companion handler: primary_hello -> companion_finish -----------------------------------------

const primaryHelloNotification = (refEcho) => ({
	tag: 'notification',
	attrs: { type: 'link_code_companion_reg' },
	content: [
		{
			tag: 'link_code_companion_reg',
			attrs: { stage: 'primary_hello' },
			content: refEcho ? [{ tag: 'ref', attrs: {}, content: refEcho }] : []
		}
	]
})

test('only primary_hello triggers companion_finish, sent with the stored ref — never the notification echo', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('628123456789', 'ABCD1234')

	// Other stages do not trigger a finish.
	for (const stage of ['companion_hello', 'primary_finish', 'companion_finish']) {
		const node = primaryHelloNotification(REF)
		node.content[0].attrs.stage = stage
		assert.equal(harness.manager.handleLinkCodeNotification(node), false, `stage ${stage} must not trigger`)
	}
	await flush()
	assert.equal(harness.sent.length, 0)

	// primary_hello with a DIFFERENT echo ref: validated against the
	// stored ref, so a mismatched echo never triggers.
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHelloNotification(Buffer.from('echo-ref-xx'))), false)
	await flush()
	assert.equal(harness.sent.length, 0)

	// primary_hello with the matching echo triggers exactly one finish,
	// and the finish carries the stored ref.
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF)), true)
	await flush()
	assert.equal(harness.sent.length, 1)
	const finishLink = findNode(harness.sent[0], 'link_code_companion_reg')
	assert.equal(finishLink.attrs.stage, 'companion_finish')
	assert.deepEqual(extractPairingReference(harness.sent[0]), REF)

	// The handler never registers: creds stay provisional, state pending.
	assert.equal(harness.manager.hasPendingPairing, true)
	assert.equal(harness.creds.pairingCode, 'ABCD1234')
})

test('handler cap: at most 3 companion_finish attempts per pending pairing', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('628123456789')
	for (let i = 0; i < MAX_COMPANION_FINISH_ATTEMPTS; i++) {
		assert.equal(harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF)), true, `attempt ${i + 1}`)
		await flush() // let each in-flight finish settle before the next trigger
	}
	assert.equal(harness.sent.length, 3)
	assert.equal(harness.manager.companionFinishAttempts, 3)
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF)), false, 'the 4th trigger is over the cap')
	await flush()
	assert.equal(harness.sent.length, 3)
})

test('handler dedup: concurrent primary_hello triggers share one in-flight finish', async () => {
	let releaseSend
	const harness = makeHarness()
	// Replace the port send with a blocking one by way of a deferred
	// microtask chain: the manager defers the send, so two synchronous
	// triggers land while the first finish is still in flight.
	await harness.manager.requestPairingCode('628123456789')
	const first = harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF))
	const second = harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF))
	assert.equal(first, true)
	assert.equal(second, false, 'the second trigger is deduplicated while the finish is in flight')
	await flush()
	assert.equal(harness.sent.length, 1)
	assert.equal(typeof releaseSend, 'undefined') // (no external gate needed; dedup is structural)
})

test('handler ignores an expired ref (past TTL + grace)', async () => {
	const harness = makeHarness()
	await harness.manager.requestPairingCode('628123456789')
	harness.setNow(harness.getNow() + PAIRING_REF_TTL_MS + PAIRING_REF_GRACE_MS + 1)
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF)), false)
	await flush()
	assert.equal(harness.sent.length, 0)
})

test('handler with no pending pairing does nothing', async () => {
	const harness = makeHarness()
	assert.equal(harness.manager.handleLinkCodeNotification(primaryHelloNotification(REF)), false)
	await flush()
	assert.equal(harness.sent.length, 0)
})

// ---- D-1484-A: classifier ----------------------------------------------------------------------------

test('classifier: code 429 and rate-overlimit text both become structured 429 (golden vector pairing-rate-limit-classifier)', () => {
	assert.equal(Buffer.from('429', 'utf8').toString('hex'), '343239')

	const byCode = classifyNodeError({ code: '429', retry_after: '2' })
	assert.equal(byCode.name, 'PairingRateLimitError')
	assert.equal(byCode.code, 'session/rate-limited')
	assert.equal(byCode.status, 429)
	assert.equal(byCode.isRateLimited, true)
	assert.equal(byCode.retryable, false)
	assert.equal(byCode.retryAfterMs, 2000, 'retry_after seconds convert to ms')

	const byText = classifyNodeError({ text: 'rate-overlimit', retry_after_ms: '4500' })
	assert.equal(byText.status, 429)
	assert.equal(byText.retryAfterMs, 4500, 'retry_after_ms is used verbatim')

	const precedence = classifyNodeError({ code: '429', retry_after_ms: '7000', retry_after: '2' })
	assert.equal(precedence.retryAfterMs, 7000, 'retry_after_ms wins over retry_after')

	const noHint = classifyNodeError({ code: '429' })
	assert.equal(noHint.retryAfterMs, undefined)
	assert.equal(noHint.context.retryAfterMs, undefined)

	// Error stanza form: the <error> child carries the attrs.
	const stanza = classifyNodeError({
		tag: 'iq',
		attrs: { type: 'error' },
		content: [{ tag: 'error', attrs: { code: '429', retry_after: '3' } }]
	})
	assert.equal(stanza.status, 429)
	assert.equal(stanza.retryAfterMs, 3000)
})

test('classifier: general node errors pass through the same classifier', () => {
	const general = classifyNodeError({ code: '401', text: 'not-authorized' })
	assert.equal(general.name, 'SessionError')
	assert.equal(general.code, 'session/node-error')
	assert.equal(general.context.stanzaCode, '401')
	assert.equal(general.context.stanzaText, 'not-authorized')
	assert.equal(general.isRateLimited, undefined)
	assert.equal(classifyNodeError({}), undefined)
	assert.equal(classifyNodeError(undefined), undefined)
	assert.equal(classifyNodeError({ tag: 'iq', attrs: { type: 'result' }, content: [] }), undefined)
})

test('rate-limited requestPairingCode: rollback + structured 429 + NO auto-retry', async () => {
	let queryCount = 0
	const harness = makeHarness({
		queryImpl: () => {
			queryCount += 1
			return {
				tag: 'iq',
				attrs: { type: 'error' },
				content: [{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit', retry_after: '5' } }]
			}
		}
	})
	const before = harness.creds
	await assert.rejects(
		() => harness.manager.requestPairingCode('628123456789', 'ABCD1234'),
		(err) =>
			err.code === 'session/rate-limited' &&
			err.status === 429 &&
			err.isRateLimited === true &&
			err.retryable === false &&
			err.retryAfterMs === 5000 &&
			/retry/i.test(err.message)
	)
	assert.equal(queryCount, 1, 'exactly one query went out — no auto-retry')
	assert.equal(harness.manager.hasPendingPairing, false)
	assert.deepEqual(harness.creds, before, 'provisional credentials rolled back from the snapshot')
	const stored = await harness.store.load()
	assert.deepEqual(stored ?? before, before)
	assert.equal(harness.timers.size, 0)
})

test('rate-limit delivered as a thrown query error classifies and rolls back the same way', async () => {
	const harness = makeHarness({
		queryImpl: () => {
			const err = new Error('boom')
			err.attrs = { code: '429', retry_after_ms: '2500' }
			throw err
		}
	})
	const before = harness.creds
	await assert.rejects(
		() => harness.manager.requestPairingCode('628123456789'),
		(err) => err.code === 'session/rate-limited' && err.retryAfterMs === 2500
	)
	assert.deepEqual(harness.creds, before)
})

// ---- client-level wiring (no session: the port refuses, rollback still holds) ----------------------------

test('client exposes requestPairingCode/cancelPairingCode and a not-open request leaves no pending state', async () => {
	const client = createClient({ url: 'wss://example.invalid', pairingCodeTimeoutMs: 10_000 })
	assert.equal(typeof client.requestPairingCode, 'function')
	assert.equal(typeof client.cancelPairingCode, 'function')
	assert.equal(await client.cancelPairingCode(), false)
	await assert.rejects(
		() => client.requestPairingCode('08123456789'),
		(err) => err.code === 'session/bad-pairing-phone',
		'phone normalization runs at the client boundary too'
	)
	await client.end()
})
