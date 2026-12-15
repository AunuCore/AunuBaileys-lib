// fix324-kernel-session.test.mjs — Batch 3.0.24 regression
// tests (group K, kernel/codec/transport/misc):
// - Item 21 (HB-1004 add. 251): xeddsaSign signed over a
//   truncated key silently and let revoked host values escape
//   raw. It now gates the key length intrinsically and
//   refuses structured (session/sign-failed).
// - Item 22 (HB-1004 add. 252): the proto encoders read host
//   payload fields raw — a throwing getter escaped bare and,
//   through the NoiseInitiator constructor, replaced the
//   structured construction verdict. Every field is now
//   snapshot once under a guard (session/bad-protobuf-value).
// - Item 23 (HB-1004 add. 253): the pairing-code node walks
//   read indices of the live content array raw — a Proxy
//   array throwing on '0' escaped the classifier. Entries
//   are copied per index under a guard; unreadable indices
//   are skipped.
// - Item 60 (HB-676 add. 116): adoptThenable's fulfilment
//   recursion had no cycle guard — a self-fulfilling
//   thenable overflowed the stack synchronously or starved
//   timers through microtasks. Adoption is now bounded by
//   identity and depth; settleThenable settles fulfilment
//   values too.
// - Item 42 slice (HB-676 add. 114): the kernel adoption
//   contract the receipt fix relies on — adoptThenable reads
//   `then` exactly once, so a flipping getter cannot confirm
//   a handoff that never settled (the messages-side pin
//   lives with group RECV).
// - Item 16 slice (HB-1004 add. 248): proto/codec shape
//   gates ran `instanceof` raw on host values — revoked
//   views threw bare TypeErrors out of the gate itself, and
//   decodeNode read subarray/length through host traps.
//   Gates are guarded; frames are measured intrinsically
//   and copied once.
// - Item 83 (HB-631 add. 5): SessionWatchdogService.dispose()
//   had no latch — markInbound/checkNow after dispose still
//   emitted, and start() resurrected it.
// - Item 80/29 bus slices (HB-1004 add. 267 / HB-975
//   add. 66): the bus side already refuses revoked handlers
//   structured (add. 215); pinned here so the client-side
//   and receiver-side verdicts keep their counterpart.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	ProtoWriter,
	classifyNodeError,
	decodeClientPayload,
	encodeCertChain,
	encodeClientPayload,
	encodeServerHello,
	extractPairingReference,
	generateX25519KeyPair,
	readProtoFields,
	xeddsaSign,
	xeddsaVerify
} from '../dist/esm/kernel/session/index.js'
import { adoptThenable, settleThenable } from '../dist/esm/kernel/thenable.js'
import { SessionWatchdogService } from '../dist/esm/services/index.js'

const isStructured = (err) => err && typeof err.code === 'string'

const throwsWithCode = (fn, code) => {
	assert.throws(fn, (err) => {
		assert.ok(isStructured(err), `expected a structured error, got: ${err}`)
		assert.equal(err.code, code)
		return true
	})
}

const revokedValue = (target) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}

const revokedFunction = () => revokedValue(() => undefined)

// ---- Item 21: HB-1004 add. 251 ----------------------------------------------

test('HB-1004 add. 251: xeddsaSign refuses a truncated private key instead of signing silently', () => {
	const pair = generateX25519KeyPair()
	const message = new TextEncoder().encode('kernel-probe')
	throwsWithCode(() => xeddsaSign({ publicKey: pair.publicKey, privateKey: pair.privateKey.subarray(0, 5) }, message), 'session/sign-failed')
	throwsWithCode(() => xeddsaSign({ publicKey: pair.publicKey, privateKey: new Uint8Array(33) }, message), 'session/sign-failed')
})

test('HB-1004 add. 251: xeddsaSign refuses revoked host values structured, never raw', () => {
	const pair = generateX25519KeyPair()
	const message = new TextEncoder().encode('kernel-probe')
	throwsWithCode(() => xeddsaSign(revokedValue({ ...pair }), message), 'session/sign-failed')
	throwsWithCode(() => xeddsaSign({ publicKey: pair.publicKey, privateKey: revokedValue(new Uint8Array(32)) }, message), 'session/sign-failed')
	throwsWithCode(() => xeddsaSign(pair, revokedValue(new Uint8Array(4))), 'session/sign-failed')
	throwsWithCode(() => xeddsaSign(pair, new Proxy(new Uint8Array(4), {})), 'session/sign-failed')
	throwsWithCode(() => xeddsaSign(null, message), 'session/sign-failed')
})

test('HB-1004 add. 251 control: a genuine pair still signs and verifies', () => {
	const pair = generateX25519KeyPair()
	const message = new TextEncoder().encode('kernel-probe')
	const signature = xeddsaSign(pair, message)
	assert.equal(signature.length, 64)
	assert.equal(xeddsaVerify(pair.publicKey, message, signature), true)
})

// ---- Item 22: HB-1004 add. 252 ----------------------------------------------

test('HB-1004 add. 252: encodeClientPayload refuses a throwing getter structured', () => {
	const payload = {
		get username() {
			throw new Error('boom-username')
		}
	}
	throwsWithCode(() => encodeClientPayload(payload), 'session/bad-protobuf-value')
	throwsWithCode(() => encodeClientPayload(revokedValue({ username: 1 })), 'session/bad-protobuf-value')
	throwsWithCode(() => encodeClientPayload(null), 'session/bad-protobuf-value')
})

test('HB-1004 add. 252: encodeClientPayload reads each field exactly once', () => {
	let reads = 0
	const payload = {
		get username() {
			reads += 1
			if (reads > 1) {
				throw new Error('second-read')
			}

			return 4242
		}
	}
	const encoded = encodeClientPayload(payload)
	assert.equal(reads, 1)
	assert.equal(decodeClientPayload(encoded).username, 4242)
})

test('HB-1004 add. 252: nested payload getters take the structured refusal too', () => {
	throwsWithCode(
		() =>
			encodeClientPayload({
				userAgent: {
					get mcc() {
						throw new Error('boom-mcc')
					}
				}
			}),
		'session/bad-protobuf-value'
	)
	throwsWithCode(
		() =>
			encodeClientPayload({
				webInfo: revokedValue({ webSubPlatform: 1 })
			}),
		'session/bad-protobuf-value'
	)
	throwsWithCode(
		() =>
			encodeServerHello({
				get ephemeral() {
					throw new Error('boom-ephemeral')
				},
				encryptedStatic: new Uint8Array(4),
				encryptedPayload: new Uint8Array(4)
			}),
		'session/bad-protobuf-value'
	)
	throwsWithCode(
		() =>
			encodeCertChain({
				leaf: revokedValue({ details: new Uint8Array(2), signature: new Uint8Array(2) }),
				intermediate: { details: new Uint8Array(2), signature: new Uint8Array(2) }
			}),
		'session/bad-protobuf-value'
	)
})

test('HB-1004 add. 252 control: a plain payload round-trips unchanged', () => {
	const payload = {
		username: 12345,
		passive: true,
		userAgent: { platform: 1, mcc: '510', appVersion: { primary: 2, secondary: 3000, tertiary: 1 } },
		webInfo: { webSubPlatform: 0 },
		pushName: 'Kernel',
		connectType: 1,
		connectReason: 1
	}
	assert.deepEqual(decodeClientPayload(encodeClientPayload(payload)), payload)
})

// ---- Item 16 slice: HB-1004 add. 248 (proto/codec gates) ---------------------

test('HB-1004 add. 248: proto gates refuse revoked views structured', () => {
	throwsWithCode(() => readProtoFields(revokedValue(new Uint8Array(4))), 'session/bad-protobuf')
	throwsWithCode(() => readProtoFields(new Proxy(new Uint8Array([0x08, 0x01]), {})), 'session/bad-protobuf')
	throwsWithCode(() => new ProtoWriter().bytesField(1, revokedValue(new Uint8Array(4))), 'session/bad-protobuf-value')
})

test('HB-1004 add. 248: decodeNode refuses revoked/proxy frames structured and ignores shadowed subarray', () => {
	throwsWithCode(() => decodeNode(revokedValue(new Uint8Array(4))), 'codec/invalid-frame')
	const frame = encodeNode({ tag: 'iq', attrs: { type: 'get' }, content: [{ tag: 'ping', attrs: {} }] })
	throwsWithCode(() => decodeNode(new Proxy(frame, {})), 'codec/invalid-frame')
	const shadowed = new Uint8Array(frame)
	Object.defineProperty(shadowed, 'subarray', {
		value() {
			throw new Error('shadow-subarray')
		}
	})
	assert.deepEqual(decodeNode(shadowed), decodeNode(frame))
	assert.deepEqual(decodeNode(frame), { tag: 'iq', attrs: { type: 'get' }, content: [{ tag: 'ping', attrs: {} }] })
})

// ---- Item 23: HB-1004 add. 253 ----------------------------------------------

const throwingIndexArray = (entries, badIndex) =>
	new Proxy(entries, {
		get(target, property, receiver) {
			if (property === String(badIndex)) {
				throw new Error(`index-${badIndex}-unreadable`)
			}

			return Reflect.get(target, property, receiver)
		}
	})

test('HB-1004 add. 253: extractPairingReference skips an unreadable content index', () => {
	const linkNode = {
		tag: 'link_code_companion_reg',
		attrs: {},
		content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-bytes') }]
	}
	const node = { tag: 'iq', attrs: {}, content: throwingIndexArray([{ tag: 'noise', attrs: {} }, linkNode], 0) }
	assert.deepEqual(extractPairingReference(node), Buffer.from('ref-bytes'))
})

test('HB-1004 add. 253: classifyNodeError skips an unreadable content index', () => {
	const errorChild = { tag: 'error', attrs: { code: '429', retry_after_ms: '1500' } }
	const stanza = { tag: 'iq', attrs: {}, content: throwingIndexArray([{ tag: 'noise', attrs: {} }, errorChild], 0) }
	const classified = classifyNodeError(stanza)
	assert.ok(classified, 'expected a classification, got undefined')
	assert.equal(classified.retryAfterMs, 1500)
})

test('HB-1004 add. 253: a content array whose length read throws classifies as no error shape', () => {
	const content = new Proxy([{ tag: 'error', attrs: { code: '500' } }], {
		get(target, property, receiver) {
			if (property === 'length') {
				throw new Error('length-unreadable')
			}

			return Reflect.get(target, property, receiver)
		}
	})
	assert.equal(classifyNodeError({ tag: 'iq', attrs: {}, content }), undefined)
	assert.equal(extractPairingReference({ tag: 'iq', attrs: {}, content }), undefined)
})

// ---- Item 60: HB-676 add. 116 ------------------------------------------------

test('HB-676 add. 116: adoptThenable rejects a synchronously self-fulfilling thenable instead of overflowing', async () => {
	const selfFulfilling = {
		then(onFulfilled) {
			onFulfilled(selfFulfilling)
		}
	}
	await assert.rejects(adoptThenable(selfFulfilling), (err) => err instanceof TypeError && /cycle/.test(err.message))
})

test('HB-676 add. 116: adoptThenable rejects a microtask self-fulfilling thenable instead of starving timers', async () => {
	const selfFulfilling = {
		then(onFulfilled) {
			queueMicrotask(() => onFulfilled(selfFulfilling))
		}
	}
	const outcome = await Promise.race([
		adoptThenable(selfFulfilling).then(
			() => 'fulfilled',
			(err) => `rejected:${err instanceof TypeError}`
		),
		new Promise((resolve) => setTimeout(() => resolve('timer-starved'), 500))
	])
	assert.equal(outcome, 'rejected:true')
})

test('HB-676 add. 116: adoptThenable bounds a two-thenable fulfilment cycle and caps long chains', async () => {
	const a = {
		then(onFulfilled) {
			onFulfilled(b)
		}
	}
	const b = {
		then(onFulfilled) {
			onFulfilled(a)
		}
	}
	await assert.rejects(adoptThenable(a), (err) => err instanceof TypeError && /cycle/.test(err.message))

	let chain = { then(onFulfilled) { onFulfilled(7) } }
	for (let i = 0; i < 200; i += 1) {
		const inner = chain
		chain = { then(onFulfilled) { onFulfilled(inner) } }
	}
	await assert.rejects(adoptThenable(chain), (err) => err instanceof TypeError && /depth cap/.test(err.message))
})

test('HB-676 add. 116 control: ordinary thenable chains still adopt', async () => {
	assert.equal(await adoptThenable({ then(onFulfilled) { onFulfilled({ then(onFulfilled2) { onFulfilled2(9) } }) } }), 9)
	assert.equal(await adoptThenable(11), 11)
	await assert.rejects(
		adoptThenable({ then(_onFulfilled, onRejected) { onRejected(new Error('host-no')) } }),
		/host-no/
	)
})

test('HB-676 add. 116: settleThenable settles a rejected fulfilment value instead of orphaning it', async () => {
	const unhandled = []
	const listener = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', listener)
	try {
		settleThenable({
			then(onFulfilled) {
				onFulfilled(Promise.reject(new Error('fulfilment-rejected')))
			}
		})
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.deepEqual(unhandled, [])
	} finally {
		process.off('unhandledRejection', listener)
	}
})

// ---- Item 42 slice: HB-676 add. 114 (kernel contract) -------------------------

test('HB-676 add. 114 (kernel slice): adoptThenable reads then once, so a flipping getter cannot fake a handoff', async () => {
	let reads = 0
	let thenCalls = 0
	const flipping = {
		get then() {
			reads += 1
			if (reads > 1) {
				return undefined
			}

			return (_onFulfilled, onRejected) => {
				thenCalls += 1
				onRejected(new Error('handoff-failed'))
			}
		}
	}
	await assert.rejects(adoptThenable(flipping), /handoff-failed/)
	assert.equal(reads, 1)
	assert.equal(thenCalls, 1)
})

// ---- Item 83: HB-631 add. 5 ---------------------------------------------------

test('HB-631 add. 5: a disposed watchdog emits nothing and cannot be resurrected', () => {
	const bus = new TypedBus()
	const events = []
	bus.on('session.watchdog', (payload) => events.push(payload.state))
	let now = 1_000_000
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, now: () => now })
	now += 5000
	assert.equal(watchdog.checkNow(), true)
	assert.deepEqual(events, ['deaf'])
	watchdog.dispose()
	watchdog.markInbound()
	assert.deepEqual(events, ['deaf'])
	now += 5000
	assert.equal(watchdog.checkNow(), false)
	assert.deepEqual(events, ['deaf'])
	watchdog.start()
	assert.equal(watchdog.getState().running, false)
	assert.equal(watchdog.checkNow(), false)
	assert.deepEqual(events, ['deaf'])
})

test('HB-631 add. 5 control: a live watchdog still reports recovered after dispose-free operation', () => {
	const bus = new TypedBus()
	const events = []
	bus.on('session.watchdog', (payload) => events.push(payload.state))
	let now = 2_000_000
	const watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, now: () => now })
	now += 5000
	assert.equal(watchdog.checkNow(), true)
	watchdog.markInbound()
	assert.deepEqual(events, ['deaf', 'recovered'])
	watchdog.dispose()
})

// ---- Item 80/29 bus slices: pins ----------------------------------------------

test('HB-1004 add. 267 (bus slice): the bus refuses a revoked handler structured', () => {
	const bus = new TypedBus()
	throwsWithCode(() => bus.on('session.watchdog', revokedFunction()), 'bus/invalid-argument')
	assert.equal(bus.listenerCount('session.watchdog'), 0)
})

test('HB-975 add. 66 (bus slice): the bus refuses a revoked error hook structured', () => {
	throwsWithCode(() => new TypedBus(revokedFunction()), 'bus/invalid-argument')
})
