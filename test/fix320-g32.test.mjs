// fix320-g32.test.mjs — batch 3.0.20 group G32 (run-2737, focus 2
// socket connection/pairing) regressions: native assimilation
// discarding a foreign then()'s rejected return at three connect
// sites (HB-676 addendum 85), sticky BoundedMap suppression
// misclassifying reuse of an evicted id as a rescue hop so a
// pending query is never told it was evicted (HB-759 addendum 3),
// tracked-send reading tracked.then twice so a flipping getter or
// a rejected then() return escapes without poisoning the spent
// nonce (HB-891 addendum 3), retry guidance from `failed` pointing
// at an illegal attempts-exhausted dispatch (HB-721 addendum 5),
// the wa-version byte cap judging a shadowable value.length
// (HB-1012 addendum 5), and an unparseable url passing WsTransport
// construction into an endless reconnect loop (HB-982 addendum
// 86). Every trial mirrors the run-2737 adjudication probe and
// fails without its fix; controls pin the behaviour that must not
// change. Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const requireTree = createRequire(new URL('../package.json', import.meta.url))
const { WebSocketServer } = requireTree('ws')

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await tick(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

// A foreign thenable that fulfils through its callback while its
// then() hands back a rejected promise — native assimilation
// discards that return and orphans the rejection.
const evilThenable = () => ({
	then(onFulfilled) {
		onFulfilled()
		return Promise.reject(new Error('evil-then-return'))
	}
})

const registeredCreds = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' },
	content
})

const rigScript = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	if (node.attrs?.xmlns === 'probe') {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
	}

	if (child === 'count') {
		return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
	}

	if (child === 'props') {
		return replyIq(node, [{ tag: 'props', attrs: { hash: 'hash-1' } }])
	}

	return replyIq(node)
}

// ---------- HB-676 addendum 85 ----------

test('fix320-connect-thenable-assimilation: a data handler returning a foreign thenable orphans nothing (HB-676 addendum 85)', async () => {
	const wss = new WebSocketServer({ port: 0 })
	await new Promise((resolve) => wss.on('listening', resolve))
	const url = `ws://127.0.0.1:${wss.address().port}`
	wss.on('connection', (ws) => ws.send('hello'))
	try {
		const evil = new WsTransport({ url })
		let gotEvil = 0
		evil.onData(() => {
			gotEvil += 1
			return evilThenable()
		})
		const beforeEvil = unhandled
		await evil.connect()
		await waitFor(() => gotEvil >= 1, 'evil handler delivery')
		await tick(200)
		assert.equal(unhandled - beforeEvil, 0, 'the rejected then() return is settled, not orphaned')
		evil.dispose()

		// Control: a native rejected handler promise was already
		// swallowed before this fix and must stay swallowed.
		const native = new WsTransport({ url })
		let gotNative = 0
		native.onData(() => {
			gotNative += 1
			return Promise.reject(new Error('native-handler-reject'))
		})
		const beforeNative = unhandled
		await native.connect()
		await waitFor(() => gotNative >= 1, 'native handler delivery')
		await tick(200)
		assert.equal(unhandled - beforeNative, 0, 'control: native rejection stays swallowed')
		native.dispose()
	} finally {
		wss.close()
	}
})

const makeFakeTransport = ({ connectImpl, closeImpl }) => {
	const handlers = { data: new Set(), close: new Set(), error: new Set() }
	return {
		state: 'idle',
		connect: connectImpl,
		send() {},
		sendTracked: async () => {},
		close: closeImpl,
		dispose() {},
		onData(h) { handlers.data.add(h); return () => handlers.data.delete(h) },
		onClose(h) { handlers.close.add(h); return () => handlers.close.delete(h) },
		onError(h) { handlers.error.add(h); return () => handlers.error.delete(h) }
	}
}

test('fix320-connect-thenable-assimilation: failed-attempt cleanup settles a foreign close() thenable (HB-676 addendum 85)', async () => {
	const fake = makeFakeTransport({
		connectImpl: async () => { throw new Error('connect boom') },
		closeImpl: () => evilThenable()
	})
	const client = createClient({
		url: 'ws://127.0.0.1:1',
		transportFactory: () => fake,
		reconnect: { enabled: false },
		initialCreds: registeredCreds()
	})
	const before = unhandled
	await assert.rejects(client.connect(), hasCode('session/connect-failed'))
	await tick(250)
	assert.equal(unhandled - before, 0, 'cleanup settles whatever close() then() returns')
	await client.end().catch(() => {})

	// Control: a native rejected close() was already swallowed.
	const nativeFake = makeFakeTransport({
		connectImpl: async () => { throw new Error('connect boom') },
		closeImpl: () => Promise.reject(new Error('native close reject'))
	})
	const nativeClient = createClient({
		url: 'ws://127.0.0.1:1',
		transportFactory: () => nativeFake,
		reconnect: { enabled: false },
		initialCreds: registeredCreds()
	})
	const beforeNative = unhandled
	await assert.rejects(nativeClient.connect(), hasCode('session/connect-failed'))
	await tick(250)
	assert.equal(unhandled - beforeNative, 0, 'control: native close rejection stays swallowed')
	await nativeClient.end().catch(() => {})
})

test('fix320-connect-thenable-assimilation: end() adopts a foreign close() thenable instead of racing it raw (HB-676 addendum 85)', async () => {
	const fake = makeFakeTransport({
		connectImpl: () => new Promise(() => {}),
		closeImpl: () => evilThenable()
	})
	const client = createClient({
		url: 'ws://127.0.0.1:1',
		transportFactory: () => fake,
		reconnect: { enabled: false },
		initialCreds: registeredCreds()
	})
	const pending = client.connect()
	pending.catch(() => {})
	await tick(80)
	const before = unhandled
	await client.end()
	await tick(250)
	assert.equal(unhandled - before, 0, 'the bounded close race settles the then() return')
})

// ---------- HB-759 addendum 3 ----------

test('fix320-boundedmap-evicted-id-reuse: reusing an evicted key with a fresh value still notifies the next victim (HB-759 addendum 3)', () => {
	const notified = []
	const map = new BoundedMap({ maxEntries: 3, onEvict: (k) => notified.push(k) })
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	map.set('d', 4)
	assert.deepEqual(notified, ['a'])
	// 'a' was evicted and its id freed; a fresh entry under the
	// same key is a new insert, not a rescue of the evicted value,
	// so the victim it displaces must be notified.
	map.set('a', 10)
	assert.deepEqual(notified, ['a', 'b'], 'the reuse victim is notified, not suppressed')
	map.set('e', 5)
	assert.deepEqual(notified, ['a', 'b', 'c'])
})

test('fix320-boundedmap-evicted-id-reuse: a deferred rescue writing back the evicted value stays suppressed (HB-759 addendum 3 control)', async () => {
	const notified = []
	const map = new BoundedMap({
		maxEntries: 3,
		onEvict: (k, v) => {
			notified.push(k)
			// Deferred rescue: the hook writes the evicted entry
			// itself back on a microtask — the ping-pong the
			// sticky suppression exists to break.
			queueMicrotask(() => map.set(k, v))
		}
	})
	map.set('a', 1)
	map.set('b', 2)
	map.set('c', 3)
	map.set('d', 4)
	await tick(50)
	assert.deepEqual(notified, ['a'], 'the rescue hop eviction is not notified back')
	assert.equal(map.get('a'), 1, 'the rescued entry is back')
	assert.equal(map.get('b'), undefined, 'the rescue victim was evicted silently')
	// A genuinely fresh insert afterwards is a new event again.
	map.set('e', 5)
	await tick(50)
	assert.ok(notified.includes('c'), 'a fresh insert after the rescue notifies normally')
})

test('fix320-boundedmap-evicted-id-reuse: a re-issued pending query does not starve the next victim of its eviction (HB-759 addendum 3)', async () => {
	const rig = await startFakeServer({ script: rigScript })
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		await tick(600)
		const settled = new Map()
		const issue = (id, timeoutMs = 6000) => {
			const p = client.session.query(
				{ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'probe', id }, content: [{ tag: 'x', attrs: {} }] },
				timeoutMs
			)
			p.then(
				() => settled.set(id, 'resolved'),
				(err) => settled.set(id, err?.code ?? 'unknown')
			)
			return p
		}
		const ids = []
		for (let i = 0; i < 1012; i += 1) {
			ids.push(`q${i}`)
			issue(`q${i}`)
		}

		await waitFor(() => ids.some((id) => settled.get(id) === 'session/query-evicted'), 'first evictions')
		const evictedIds = ids.filter((id) => settled.get(id) === 'session/query-evicted')
		const lastEvicted = evictedIds.at(-1)
		const victim = ids[ids.indexOf(lastEvicted) + 1]
		// The evicted id is free again: re-issuing it is a fresh
		// query whose insert evicts `victim`.
		issue(lastEvicted)
		await waitFor(() => settled.get(victim) === 'session/query-evicted', 'victim eviction notice', 4000)
		assert.equal(settled.get(victim), 'session/query-evicted', 'the victim settles at eviction, not at its own timeout')
		// And its id was freed by the notice: re-issuing it is
		// accepted instead of refused as a duplicate.
		issue(victim, 300)
		await tick(150)
		assert.notEqual(settled.get(victim), 'session/duplicate-query-id')
	} finally {
		await Promise.race([client.end().catch(() => {}), tick(3000)])
		await Promise.race([rig.close().catch(() => {}), tick(3000)])
	}
})

// ---------- HB-891 addendum 3 ----------

const startWrappedClient = async (sendTrackedImpl) => {
	const rig = await startFakeServer({ script: rigScript })
	let evil = true
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false },
		transportFactory: (url) => {
			const real = new WsTransport({ url })
			return {
				get state() { return real.state },
				connect: () => real.connect(),
				send: (d) => real.send(d),
				sendTracked: (d) => (evil ? sendTrackedImpl(real, d) : real.sendTracked(d)),
				close: () => real.close(),
				dispose: () => real.dispose(),
				onData: (h) => real.onData(h),
				onClose: (h) => real.onClose(h),
				onError: (h) => real.onError(h),
				notePartialFramePending: (p) => real.notePartialFramePending(p)
			}
		}
	})
	await client.connect()
	await tick(400)
	return { rig, client, setEvil: (v) => { evil = v } }
}

const probeNode = (id) => ({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'probe', id }, content: [{ tag: 'x', attrs: {} }] })

const rigHas = (rig, id) => rig.receivedNodes.some((n) => n.attrs?.id === id)

// Poison proof, race-free: issue the next send immediately. The
// harm HB-891 exists to prevent is a FALSE SUCCESS — the next
// frame encrypted under the nonce after the spent one, reported
// resolved here while the peer drops it on AEAD. So a resolved
// next send is only acceptable when the rig actually receives
// the frame (a re-established session under a fresh cipher);
// without the poison it resolves and the rig never sees it.
const assertPoisonedAndNextSendSafe = async ({ rig, client, setEvil }, nextId) => {
	setEvil(false)
	let nextCode = 'resolved'
	try {
		await client.session.sendNodeTracked(probeNode(nextId))
	} catch (err) {
		nextCode = err?.code ?? 'unknown'
	}

	if (nextCode === 'resolved') {
		await waitFor(() => rigHas(rig, nextId), 'next frame actually delivered, not a false success', 3000)
	} else {
		assert.ok(
			['session/session-poisoned', 'session/not-open', 'session/transport-closed', 'session/send-failed'].includes(nextCode),
			`next send refused while poisoned, got ${nextCode}`
		)
		// And the poison really dropped the session for
		// re-handshake instead of leaving it registered.
		await waitFor(() => client.session.state() !== 'registered', 'poison close drops the session', 3000)
	}
}

const teardown = async (client, rig) => {
	await Promise.race([client.end().catch(() => {}), tick(3000)])
	await Promise.race([rig.close().catch(() => {}), tick(3000)])
}

test('fix320-tracked-send-then-flip: a flipping then getter fails the send and poisons the spent nonce (HB-891 addendum 3)', async () => {
	const flipping = () => {
		let reads = 0
		return {
			get then() {
				reads += 1
				return reads === 1 ? (onFulfilled) => { onFulfilled() } : 42
			}
		}
	}
	const wrapped = await startWrappedClient(() => flipping())
	try {
		await assert.rejects(wrapped.client.session.sendNodeTracked(probeNode('c1')), hasCode('session/send-failed'))
		await assertPoisonedAndNextSendSafe(wrapped, 'c2')
	} finally {
		await teardown(wrapped.client, wrapped.rig)
	}
})

test('fix320-tracked-send-then-flip: a then() returning a rejected promise fails the send and poisons (HB-891 addendum 3)', async () => {
	const wrapped = await startWrappedClient(() => evilThenable())
	try {
		const before = unhandled
		await assert.rejects(wrapped.client.session.sendNodeTracked(probeNode('c3')), hasCode('session/send-failed'))
		await tick(150)
		assert.equal(unhandled - before, 0, 'the rejected then() return is settled, not orphaned')
		await assertPoisonedAndNextSendSafe(wrapped, 'c4')
	} finally {
		await teardown(wrapped.client, wrapped.rig)
	}
})

test('fix320-tracked-send-then-flip: a native rejected write still poisons (HB-891 addendum 3 control)', async () => {
	const wrapped = await startWrappedClient(() => Promise.reject(new Error('write boom')))
	try {
		await assert.rejects(wrapped.client.session.sendNodeTracked(probeNode('c5')), hasCode('session/send-failed'))
		await assertPoisonedAndNextSendSafe(wrapped, 'c6')
	} finally {
		await teardown(wrapped.client, wrapped.rig)
	}
})

// ---------- HB-721 addendum 5 ----------

test('fix320-pairing-retry-exhausted-guidance: retry from failed points at reset, not at an illegal dispatch (HB-721 addendum 5)', () => {
	const machine = new PairingMachine({ maxAttempts: 2 })
	const driveToFailed = () => {
		machine.dispatch('begin')
		machine.dispatch('transport-open')
		machine.dispatch('handshake-done')
		machine.dispatch('scan-completed')
		machine.dispatch('attempt-failed')
	}
	driveToFailed()
	assert.equal(machine.state, 'failed')
	machine.dispatch('retry')
	machine.dispatch('retry')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	machine.dispatch('scan-completed')
	machine.dispatch('attempt-failed')
	assert.equal(machine.state, 'failed')
	let retryError
	try {
		machine.dispatch('retry')
	} catch (err) {
		retryError = err
	}

	assert.equal(retryError?.code, 'session/attempts-exhausted')
	assert.equal(machine.can('attempts-exhausted'), false, 'attempts-exhausted is not dispatchable from failed')
	assert.match(retryError.message, /reset/, 'the guidance names the exit that exists from failed')
	assert.doesNotMatch(retryError.message, /dispatch attempts-exhausted/, 'the guidance must not send the caller into an illegal transition')
	machine.dispatch('reset')
	assert.equal(machine.state, 'idle')
})

test('fix320-pairing-retry-exhausted-guidance: retry from recovering still points at attempts-exhausted (HB-721 addendum 5 control)', () => {
	const machine = new PairingMachine({ maxAttempts: 1 })
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	const failed = machine.dispatch('attempt-failed')
	assert.equal(machine.state, 'recovering')
	assert.equal(failed.attemptsExhausted, true)
	let retryError
	try {
		machine.dispatch('retry')
	} catch (err) {
		retryError = err
	}

	assert.equal(retryError?.code, 'session/attempts-exhausted')
	assert.match(retryError.message, /dispatch attempts-exhausted/, 'from recovering the dedicated event is the legal exit')
	machine.dispatch('attempts-exhausted')
	assert.equal(machine.state, 'failed')
})

// ---------- HB-1012 addendum 5 ----------

const versionFetch = (text, shadowLength) => async () => {
	const chunk = new TextEncoder().encode(text)
	if (shadowLength) {
		Object.defineProperty(chunk, 'length', { value: 0 })
	}

	let sent = false
	return {
		ok: true,
		status: 200,
		body: {
			getReader: () => ({
				read: async () => {
					if (sent) {
						return { done: true, value: undefined }
					}

					sent = true
					return { done: false, value: chunk }
				},
				cancel: async () => {},
				releaseLock: () => {}
			}),
			cancel: async () => {}
		},
		text: async () => text
	}
}

test('fix320-wa-version-shadow-length: a chunk with a shadowed length cannot slip the byte cap (HB-1012 addendum 5)', async () => {
	const bigText = `${'x'.repeat(5 * 1024 * 1024)}"client_revision":1058448692`
	const genuine = await fetchLatestWaWebVersion({ fetchImpl: versionFetch(bigText, false), timeoutMs: 5000 })
	assert.equal(genuine.isLatest, false, 'control: an over-cap body falls back')

	const shadowed = await fetchLatestWaWebVersion({ fetchImpl: versionFetch(bigText, true), timeoutMs: 5000 })
	assert.equal(shadowed.isLatest, false, 'the cap judges the intrinsic byte length, not the shadowed length')
	assert.deepEqual(shadowed.version, genuine.version)
})

test('fix320-wa-version-shadow-length: a small shadowed chunk still reads by its intrinsic length (HB-1012 addendum 5 control)', async () => {
	const smallText = 'x"client_revision":1058448692'
	const shadowed = await fetchLatestWaWebVersion({ fetchImpl: versionFetch(smallText, true), timeoutMs: 5000 })
	assert.equal(shadowed.isLatest, true, 'an under-cap body is accepted on its real bytes')
	assert.deepEqual(shadowed.version, [2, 3000, 1058448692])
})

// ---------- HB-982 addendum 86 ----------

test('fix320-ws-unparseable-url: an unparseable url is bad-options at construction (HB-982 addendum 86)', () => {
	assert.throws(() => new WsTransport({ url: '://bad' }), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'ws://[::1' }), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: '::bad', reconnect: { baseMs: 30, factor: 1, maxMs: 60 } }), hasCode('transport/bad-options'))
	// Controls: the scheme verdict and a parseable ws url stand.
	assert.throws(() => new WsTransport({ url: 'http://127.0.0.1:9' }), hasCode('transport/bad-options'))
	const ok = new WsTransport({ url: 'ws://127.0.0.1:9' })
	assert.equal(ok.state, 'idle')
	ok.dispose()
})

test('fix320-ws-unparseable-url: a socket-level connect failure still surfaces as connect-failed with its close (HB-982 addendum 86 control)', async () => {
	const transport = new WsTransport({ url: 'ws://127.0.0.1:1' })
	const closes = []
	transport.onClose((info) => closes.push(info))
	await assert.rejects(transport.connect(), hasCode('transport/connect-failed'))
	assert.equal(closes.length, 1)
	assert.equal(closes[0].unexpected, true)
	transport.dispose()
})
