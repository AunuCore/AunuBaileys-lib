// Fix 3.0.24 regression tests — HB-1004 addenda 247-250,
// adjudication slices: the remaining unguarded shape probes in
// the noise session (src/kernel/session/noise.ts), the
// WebSocket transport (src/kernel/transport/ws-transport.ts)
// and the session watchdog (src/services/session-watchdog.ts).
//
// `Array.isArray` and `instanceof` run a revoked Proxy's
// getPrototypeOf trap and throw a raw TypeError; `typeof`
// answers 'function' for a revoked callable Proxy whose every
// call throws. Each site below used to leak the raw throw (or
// accept the dead callable) instead of its structured verdict.
// The probes now run guarded (isArrayValue / isByteArray /
// isSessionErrorValue / isTransportErrorValue /
// isKernelErrorValue / isLiveFunction), so a value that cannot
// answer its own shape takes the site's structured refusal.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError, SessionError, TransportError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import {
	FrameReassembler,
	NoiseInitiator,
	NoiseResponder,
	STREAM_HEADER,
	TransportCipher,
	buildStreamIntro,
	frameMessage,
	verifyCertChain
} from '../dist/esm/kernel/session/noise.js'
import { WsTransport, snapshotWsHeaders } from '../dist/esm/kernel/transport/ws-transport.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const revoked = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

const revokedCallable = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const assertSession = (err, code, label) => {
	assert.ok(err instanceof SessionError, `${label}: expected a structured SessionError, got ${err}`)
	assert.equal(err.code, `session/${code}`, label)
}

const assertTransport = (err, code, label) => {
	assert.ok(err instanceof TransportError, `${label}: expected a structured TransportError, got ${err}`)
	assert.equal(err.code, `transport/${code}`, label)
}

const assertKernel = (err, code, label) => {
	assert.ok(err instanceof KernelError, `${label}: expected a structured KernelError, got ${err}`)
	assert.equal(err.code, code, label)
}

const KEY32 = new Uint8Array(32).fill(7)

// ---- noise: byte-shape probes (addendum 248) -------------------------------

test('HB-1004 add. 248: buildStreamIntro refuses a revoked routing blob structured', () => {
	assert.throws(() => buildStreamIntro(revoked()), (err) => {
		assertSession(err, 'bad-routing-info', 'routingInfo verdict')
		return true
	})
})

test('HB-1004 add. 248: frameMessage refuses a revoked payload structured', () => {
	assert.throws(() => frameMessage(revoked()), (err) => {
		assertSession(err, 'bad-frame', 'payload verdict')
		return true
	})
})

test('HB-1004 add. 248: FrameReassembler.push refuses a revoked chunk structured', () => {
	const reassembler = new FrameReassembler()
	try {
		assert.throws(() => reassembler.push(revoked()), (err) => {
			assertSession(err, 'bad-frame', 'chunk verdict')
			return true
		})
	} finally {
		reassembler.dispose()
	}
})

test('HB-1004 add. 248: TransportCipher refuses revoked keys and revoked plaintext/ciphertext structured', () => {
	assert.throws(() => new TransportCipher(revoked(), KEY32), (err) => {
		assertSession(err, 'bad-counter', 'sendKey verdict')
		return true
	})
	assert.throws(() => new TransportCipher(KEY32, revoked()), (err) => {
		assertSession(err, 'bad-counter', 'recvKey verdict')
		return true
	})
	// Batch 3.1.1 amendment (fix1782): equal direction keys refuse.
	const cipher = new TransportCipher(KEY32, new Uint8Array(32).fill(8))
	assert.throws(() => cipher.encrypt(revoked()), (err) => {
		assertSession(err, 'bad-frame', 'plaintext verdict')
		return true
	})
	assert.throws(() => cipher.decrypt(revoked()), (err) => {
		assertSession(err, 'bad-frame', 'ciphertext verdict')
		return true
	})
})

// ---- noise: array-shape probes (addendum 247) ------------------------------

test('HB-1004 add. 247: FrameReassembler refuses revoked options structured', () => {
	assert.throws(() => new FrameReassembler(revoked()), (err) => {
		assertSession(err, 'bad-frame-options', 'options verdict')
		return true
	})
})

test('HB-1004 add. 247: TransportCipher refuses revoked initial counters structured', () => {
	assert.throws(() => new TransportCipher(KEY32, new Uint8Array(32).fill(8), revoked()), (err) => {
		assertSession(err, 'bad-counter', 'counters verdict')
		return true
	})
})

test('HB-1004 add. 247: NoiseInitiator and NoiseResponder refuse revoked options structured', () => {
	assert.throws(() => new NoiseInitiator(revoked()), (err) => {
		assertSession(err, 'bad-noise-options', 'initiator options verdict')
		return true
	})
	assert.throws(() => new NoiseResponder(revoked()), (err) => {
		assertSession(err, 'bad-noise-options', 'responder options verdict')
		return true
	})
})

test('HB-1004 add. 247/248: NoiseInitiator refuses revoked prologue, payload and identity halves structured', () => {
	const identity = generateX25519KeyPair()
	const bad = (options, label) =>
		assert.throws(() => new NoiseInitiator(options), (err) => {
			assertSession(err, 'bad-noise-options', label)
			return true
		})
	bad({ identity, prologue: revoked(), clientPayload: {} }, 'prologue verdict')
	// Batch 3.1.5 fix2209: the initiator now judges definitive
	// fields on the client payload before encoding, and a revoked
	// payload's unreadable fields fail that judgement closed, so
	// the verdict is bad-noise-options (previously the payload
	// encoder's bad-protobuf-value, HB-1004 addendum 252).
	assert.throws(() => new NoiseInitiator({ identity, prologue: STREAM_HEADER, clientPayload: revoked() }), (err) => {
		assertSession(err, 'bad-noise-options', 'clientPayload verdict')
		return true
	})
	bad({ identity, prologue: STREAM_HEADER, clientPayload: {}, certRootPublicKey: revoked() }, 'certRoot verdict')
	bad({ identity: { publicKey: revoked(), privateKey: identity.privateKey }, prologue: STREAM_HEADER, clientPayload: {} }, 'identity half verdict')
	bad({ identity: revoked(), prologue: STREAM_HEADER, clientPayload: {} }, 'identity verdict')
})

test('HB-1004 add. 247/248: NoiseResponder refuses revoked prologue and cert-chain bytes structured', () => {
	const identity = generateX25519KeyPair()
	const chain = {
		leaf: { details: Uint8Array.of(1), signature: Uint8Array.of(2) },
		intermediate: { details: Uint8Array.of(3), signature: Uint8Array.of(4) }
	}
	const bad = (options, label) =>
		assert.throws(() => new NoiseResponder(options), (err) => {
			assertSession(err, 'bad-noise-options', label)
			return true
		})
	bad({ identity, prologue: revoked(), certChain: chain }, 'prologue verdict')
	bad(
		{ identity, prologue: STREAM_HEADER, certChain: { leaf: { details: revoked(), signature: Uint8Array.of(2) }, intermediate: chain.intermediate } },
		'certChain bytes verdict'
	)
	bad({ identity, prologue: STREAM_HEADER, certChain: revoked() }, 'certChain verdict')
})

test('HB-1004 add. 247/248: verifyCertChain refuses revoked chain, chain bytes and root key structured', () => {
	const chain = {
		leaf: { details: Uint8Array.of(1), signature: Uint8Array.of(2) },
		intermediate: { details: Uint8Array.of(3), signature: Uint8Array.of(4) }
	}
	assert.throws(() => verifyCertChain(revoked(), KEY32, 0), (err) => {
		assertSession(err, 'bad-certificate', 'chain verdict')
		return true
	})
	assert.throws(
		() => verifyCertChain({ leaf: { details: revoked(), signature: Uint8Array.of(2) }, intermediate: chain.intermediate }, KEY32, 0),
		(err) => {
			assertSession(err, 'bad-certificate', 'leaf details verdict')
			return true
		}
	)
	assert.throws(() => verifyCertChain(chain, revoked(), 0), (err) => {
		assertSession(err, 'bad-certificate', 'root key verdict')
		return true
	})
})

// ---- noise: catch classification + callable verdicts (addenda 249/250) -----

test('HB-1004 add. 249: a getter throwing a revoked Proxy takes the structured refusal, not a raw throw out of the catch', () => {
	const options = {}
	Object.defineProperty(options, 'partialFrameTimeoutMs', {
		get() {
			throw revoked()
		}
	})
	assert.throws(() => new FrameReassembler(options), (err) => {
		assertSession(err, 'bad-frame-options', 'hostRead catch verdict')
		return true
	})
})

test('HB-1004 add. 250: FrameReassembler refuses a revoked expiry callback at construction', () => {
	assert.throws(() => new FrameReassembler({ onPartialFrameTimeout: revokedCallable() }), (err) => {
		assertSession(err, 'bad-frame-options', 'expiry callback verdict')
		return true
	})
})

test('HB-1004 add. 247-250 control: live noise values still work end to end', async () => {
	assert.deepEqual([...buildStreamIntro()], [87, 65, 6, 3])
	const reassembler = new FrameReassembler()
	try {
		const frames = reassembler.push(frameMessage(Uint8Array.of(1, 2, 3)))
		assert.deepEqual(frames.map((f) => [...f]), [[1, 2, 3]])
	} finally {
		reassembler.dispose()
	}
	// Batch 3.1.1 amendment (fix1782): mirrored distinct direction keys.
	const a = new TransportCipher(KEY32, new Uint8Array(32).fill(8))
	const b = new TransportCipher(new Uint8Array(32).fill(8), KEY32)
	assert.deepEqual([...b.decrypt(a.encrypt(Uint8Array.of(9, 8, 7)))], [9, 8, 7])
	const initiator = new NoiseInitiator({ identity: generateX25519KeyPair(), prologue: STREAM_HEADER, clientPayload: {} })
	assert.ok(initiator.clientHello().length > 0)
	const responder = new NoiseResponder({
		identity: generateX25519KeyPair(),
		prologue: STREAM_HEADER,
		certChain: {
			leaf: { details: Uint8Array.of(1), signature: Uint8Array.of(2) },
			intermediate: { details: Uint8Array.of(3), signature: Uint8Array.of(4) }
		}
	})
	assert.ok(responder)
	// A live expiry callback still receives the structured timeout.
	let expiryError
	const expiring = new FrameReassembler({
		partialFrameTimeoutMs: 20,
		onPartialFrameTimeout: (err) => {
			expiryError = err
		}
	})
	try {
		expiring.push(Uint8Array.of(0, 0))
		await new Promise((resolve) => setTimeout(resolve, 90))
		assertSession(expiryError, 'frame-reassembly-timeout', 'live expiry callback')
	} finally {
		expiring.dispose()
	}
	// A shape-valid chain with garbage bytes fails structured, never raw.
	assert.throws(
		() =>
			verifyCertChain(
				{
					leaf: { details: Uint8Array.of(1, 2, 3), signature: Uint8Array.of(2) },
					intermediate: { details: Uint8Array.of(3), signature: Uint8Array.of(4) }
				},
				KEY32,
				0
			),
		(err) => err instanceof SessionError
	)
})

// ---- ws-transport -----------------------------------------------------------

test('HB-1004 add. 247: snapshotWsHeaders refuses a revoked headers record structured', () => {
	assert.throws(() => snapshotWsHeaders(revoked()), (err) => {
		assertTransport(err, 'bad-options', 'headers verdict')
		return true
	})
})

test('HB-1004 add. 247: snapshotWsHeaders refuses a headers record whose enumeration throws', () => {
	const hostile = new Proxy(
		{},
		{
			ownKeys() {
				throw new Error('trap exploded')
			}
		}
	)
	assert.throws(() => snapshotWsHeaders(hostile), (err) => {
		assertTransport(err, 'bad-options', 'enumeration verdict')
		return true
	})
	const throwingValue = {}
	Object.defineProperty(throwingValue, 'Origin', {
		enumerable: true,
		get() {
			throw revoked()
		}
	})
	assert.throws(() => snapshotWsHeaders(throwingValue), (err) => {
		assertTransport(err, 'bad-options', 'value getter verdict')
		return true
	})
})

test('HB-1004 add. 247: WsTransport refuses revoked options, headers and reconnect structured', () => {
	assert.throws(() => new WsTransport(revoked()), (err) => {
		assertTransport(err, 'bad-options', 'options verdict')
		return true
	})
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:9', headers: revoked() }), (err) => {
		assertTransport(err, 'bad-options', 'headers verdict')
		return true
	})
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:9', reconnect: revoked() }), (err) => {
		assertTransport(err, 'bad-options', 'reconnect verdict')
		return true
	})
})

test('HB-1004 add. 250: WsTransport refuses a revoked handler instead of counting a dead registration', () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:9' })
	try {
		assert.throws(() => transport.onData(revokedCallable()), (err) => {
			assertTransport(err, 'bad-handler', 'handler verdict')
			return true
		})
		assert.equal(transport.handlerCount, 0, 'a dead handler must not be counted')
	} finally {
		transport.dispose()
	}
})

test('HB-1004 add. 247-250 control: live ws values still work', () => {
	assert.deepEqual(snapshotWsHeaders({ Origin: 'https://example.invalid' }), { Origin: 'https://example.invalid' })
	const transport = new WsTransport({ url: 'ws://127.0.0.1:9', headers: { Origin: 'https://example.invalid' }, reconnect: { baseMs: 100 } })
	try {
		const off = transport.onData(() => {})
		assert.equal(transport.handlerCount, 1)
		off()
		assert.equal(transport.handlerCount, 0)
	} finally {
		transport.dispose()
	}
})

// ---- session watchdog --------------------------------------------------------

test('HB-1004 add. 247: SessionWatchdogService refuses revoked options and a revoked bus structured', () => {
	assert.throws(() => new SessionWatchdogService(revoked()), (err) => {
		assertKernel(err, 'service/invalid-request', 'options verdict')
		return true
	})
	assert.throws(() => new SessionWatchdogService({ bus: revoked() }), (err) => {
		assertKernel(err, 'service/invalid-request', 'bus verdict')
		return true
	})
})

test('HB-1004 add. 250: SessionWatchdogService refuses a revoked bus emit instead of dying at bind', () => {
	assert.throws(() => new SessionWatchdogService({ bus: { emit: revokedCallable() } }), (err) => {
		assertKernel(err, 'service/invalid-request', 'emit verdict')
		return true
	})
})

test('HB-1004 add. 250: SessionWatchdogService refuses revoked probes and clock structured', () => {
	const bus = new TypedBus()
	for (const field of ['isConnected', 'isHealthy', 'now']) {
		assert.throws(() => new SessionWatchdogService({ bus, [field]: revokedCallable() }), (err) => {
			assertKernel(err, 'service/invalid-request', `${field} verdict`)
			return true
		})
	}
})

test('HB-1004 add. 249: a watchdog option getter throwing a revoked Proxy takes the structured refusal', () => {
	const options = { bus: new TypedBus() }
	Object.defineProperty(options, 'isConnected', {
		get() {
			throw revoked()
		}
	})
	assert.throws(() => new SessionWatchdogService(options), (err) => {
		assertKernel(err, 'service/invalid-request', 'hostRead catch verdict')
		return true
	})
})

test('HB-1004 add. 249: a revoked value planted in the episode fallback slot does not throw raw', () => {
	const fallbackKey = Symbol.for('aunucore.watchdog-episode-fallback.v1')
	globalThis[fallbackKey] = revoked()
	try {
		// A frozen bus refuses the episode property, so construction
		// takes the globalThis fallback path that probes the slot.
		const bus = Object.freeze({ emit() {} })
		const watchdog = new SessionWatchdogService({ bus })
		try {
			assert.equal(watchdog.getState().firedForEpisode, false)
		} finally {
			watchdog.dispose()
		}
	} finally {
		delete globalThis[fallbackKey]
	}
})

test('HB-1004 add. 247-250 control: a live watchdog still reports a deaf episode once', () => {
	let t = 0
	const watchdog = new SessionWatchdogService({ bus: new TypedBus(), quietAfterMs: 1000, now: () => t })
	try {
		assert.equal(watchdog.checkNow(), false)
		t = 60_000
		assert.equal(watchdog.checkNow(), true, 'a quiet connected session reports deaf')
		assert.equal(watchdog.checkNow(), false, 'one episode reports once')
		watchdog.markInbound()
		assert.equal(watchdog.checkNow(), false, 'inbound traffic closes the episode')
	} finally {
		watchdog.dispose()
	}
})
