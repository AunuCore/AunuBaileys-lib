// fix319-a-client.test.mjs — batch 3.0.19 cluster A (client/socket)
// regressions. Fully offline against the fake-server rig / stubs.
//
// - HB-1035 (+ addenda 1-2, HIGH): ib/offline_preview went unanswered
//   (no ib/offline_batch drain request) and message/notification/
//   receipt stanzas were never acked from the client core; a
//   registered session died on the server idle timer (~55 s).
// - HB-1032: server session stanza handlers had no `from` binding,
//   QR refs were unvalidated, close codes parsed via Number().
// - HB-1033: switchPairingChannel('scan') never started the QR chain
//   over refs queued while the code channel was active.
// - HB-520 addendum 2: iq error replies carrying count/digest
//   children were trusted as healthy answers.
// - HB-1018 addendum 22: C0/DEL control bytes passed identifier
//   guards on the socket/pairing path; classifyNodeError uncapped.
// - HB-1004 addendum 59 (reconnect half): the waiting object was
//   handed to onWaiting and the getter live, aliasing manager state.
// - HB-676 addendum 33: an instantly-resolving injected sleep spun
//   the reconnect loop in microtasks forever.
// - HB-1012 addendum 1: the version-fetch body phase had no time
//   bound; a stalled body parked the fetch forever.
// - HB-982 addendum 15: socket/pairing material was fully
//   materialized before its exact cap was judged.
// - HB-1004 addendum 65: FrameReassembler held large chunks live;
//   a post-push mutation rewrote the buffered frame.
// - HB-676 addendum 35: a throwing injected setTimer poisoned the
//   pairing-code save chain; the rollback save never landed.
// - HB-895 addendum 8: uploadPreKeyBundle trusted provider returns
//   (preKeys entries, registrationId, identityKeyPair) unchecked.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { stubSignalProvider } from './helpers/signal-provider.mjs'

import { createClient, fetchLatestWaWebVersion } from '../dist/esm/client/index.js'
import { encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	PairingCodeManager,
	buildCompanionFinishNode,
	buildPairingCompanionHelloNode,
	classifyNodeError,
	generateX25519KeyPair,
	normalizeCredentials,
	normalizeKeyMaterial,
	normalizePairingPhone,
	pairingRefsEqual,
	snapshotCredentials
} from '../dist/esm/kernel/session/index.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { startFakeServer } from './helpers/fake-server.mjs'

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so base64 creds fixtures carry genuine X25519 pairs.
const genuineB64Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		public: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('base64'),
		private: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32)).toString('base64')
	}
}

const waitFor = async (predicate, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const replyIq = (node, content = []) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content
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

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}
}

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

const qrClient = async (qrTimeoutMs = 40) => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs,
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return { rig, client, qrs }
}

const pairDeviceStanza = (id, refs, from = '@s.whatsapp.net') => ({
	tag: 'iq',
	attrs: { from, type: 'set', id, xmlns: 'md' },
	content: [
		{
			tag: 'pair-device',
			attrs: {},
			content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') }))
		}
	]
})

// ---------------------------------------------------------------- HB-1035

test('HB-1035: ib offline_preview is answered once with ib offline_batch count=100', async () => {
	const { rig, client } = await qrClient()
	try {
		await pushNode(rig, { tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: {} }] })
		await waitFor(
			() =>
				rig.receivedNodes.some(
					(node) => node.tag === 'ib' && node.content?.[0]?.tag === 'offline_batch'
				),
			'offline_batch reply'
		)
		const replies = rig.receivedNodes.filter(
			(node) => node.tag === 'ib' && node.content?.[0]?.tag === 'offline_batch'
		)
		assert.equal(replies.length, 1)
		assert.equal(replies[0].content[0].attrs.count, '100')
		// An ib/offline stanza carries no reply obligation.
		await pushNode(rig, { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '3' } }] })
		await new Promise((resolve) => setTimeout(resolve, 120))
		assert.equal(
			rig.receivedNodes.filter((node) => node.content?.[0]?.tag === 'offline_batch').length,
			1
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 1: message/notification/receipt are acked from the core, call is not double-acked', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'digest') {
				return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			}

			if (child === 'count') {
				return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
			}

			return replyIq(node)
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'MSG1', from: '628999@s.whatsapp.net', participant: '628888@s.whatsapp.net', type: 'text' },
			content: []
		})
		await pushNode(rig, {
			tag: 'notification',
			attrs: { id: 'NOT1', from: '@s.whatsapp.net', type: 'w:gp2' },
			content: []
		})
		await pushNode(rig, {
			tag: 'receipt',
			attrs: { id: 'REC1', from: '628999@s.whatsapp.net', type: 'read' },
			content: []
		})
		await pushNode(rig, {
			tag: 'call',
			attrs: { id: 'CALL1', from: '628999@s.whatsapp.net' },
			content: []
		})
		await pushNode(rig, { tag: 'message', attrs: { from: '628999@s.whatsapp.net' }, content: [] })
		await waitFor(
			() => rig.receivedNodes.filter((node) => node.tag === 'ack').length >= 3,
			'three stanza acks'
		)
		await new Promise((resolve) => setTimeout(resolve, 120))
		const acks = rig.receivedNodes.filter((node) => node.tag === 'ack')
		assert.equal(acks.length, 3, 'call and id-less message produce no core ack')
		const byClass = Object.fromEntries(acks.map((ack) => [ack.attrs.class, ack.attrs]))
		assert.deepEqual(byClass.message, {
			class: 'message',
			id: 'MSG1',
			to: '628999@s.whatsapp.net',
			participant: '628888@s.whatsapp.net',
			type: 'text',
			from: '6212345@s.whatsapp.net'
		})
		assert.equal(byClass.notification.id, 'NOT1')
		assert.equal(byClass.notification.to, '@s.whatsapp.net', 'HB-1035 addendum 32: the ack echoes the JID-pair-decoded server address')
		assert.equal(byClass.notification.type, 'w:gp2')
		assert.equal(byClass.receipt.id, 'REC1')
		assert.equal(byClass.receipt.type, 'read')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 2: peer offline_preview draws no batch; server previews coalesce per drain window', async () => {
	const { rig, client } = await qrClient()
	const batches = () =>
		rig.receivedNodes.filter((node) => node.content?.[0]?.tag === 'offline_batch').length
	try {
		// A peer-spoofed preview is not a server stanza: no batch.
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '628999@s.whatsapp.net' },
			content: [{ tag: 'offline_preview', attrs: {} }]
		})
		await new Promise((resolve) => setTimeout(resolve, 120))
		assert.equal(batches(), 0, 'peer preview must not draw an offline_batch')
		// Twenty server previews inside one drain window: one batch.
		for (let i = 0; i < 20; i++) {
			await pushNode(rig, {
				tag: 'ib',
				attrs: { from: '@s.whatsapp.net' },
				content: [{ tag: 'offline_preview', attrs: {} }]
			})
		}
		await waitFor(() => batches() >= 1, 'coalesced offline_batch')
		await new Promise((resolve) => setTimeout(resolve, 120))
		assert.equal(batches(), 1, 'previews inside one drain window coalesce')
		// Drain complete re-arms: the next preview is a new window.
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'offline', attrs: { count: '100' } }]
		})
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'offline_preview', attrs: {} }]
		})
		await waitFor(() => batches() >= 2, 'offline_batch for the next drain window')
		assert.equal(batches(), 2)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1035 add. 2: core ack waits for async stanza handlers to settle', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? replyIq(node) : undefined)
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		let release
		const gate = new Promise((resolve) => {
			release = resolve
		})
		let handlerDone = false
		client.session.onNode('message', async () => {
			await gate
			handlerDone = true
		})
		await pushNode(rig, {
			tag: 'message',
			attrs: { id: 'MSG-ASYNC', from: '628999@s.whatsapp.net', type: 'text' },
			content: []
		})
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(handlerDone, false)
		assert.equal(
			rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === 'MSG-ASYNC'),
			false,
			'no ack before the async handler settles'
		)
		release()
		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === 'MSG-ASYNC'),
			'ack after handler settle'
		)
		assert.equal(handlerDone, true, 'ack lands only after the handler processed the stanza')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ---------------------------------------------------------------- HB-1032

test('HB-1032: peer-from pair-device/failure/success are ignored, bad QR refs filtered', async () => {
	const { rig, client, qrs } = await qrClient()
	const closes = []
	client.events.on('close', (info) => closes.push(info))
	try {
		await pushNode(rig, pairDeviceStanza('PEER1', ['peer-ref'], '628999@s.whatsapp.net'))
		await pushNode(rig, { tag: 'failure', attrs: { from: '628999@s.whatsapp.net', reason: '401' } })
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(qrs.length, 0, 'no QR from a peer pair-device')
		assert.equal(
			rig.receivedNodes.some((node) => node.attrs?.id === 'PEER1'),
			false,
			'peer pair-device is not acked'
		)
		assert.equal(closes.length, 0, 'peer failure does not close the session')
		assert.equal(client.session.state(), 'awaiting-scan')
		// Server pair-device: whitespace/comma/control/oversized refs
		// are dropped, the clean ref still cycles.
		await pushNode(
			rig,
			pairDeviceStanza('SRV1', ['bad ref', 'a,b', 'nul\u0000ref', 'x'.repeat(5000), 'good-ref'])
		)
		await waitFor(() => qrs.length >= 1, 'QR from the clean ref')
		assert.ok(qrs[0].value.includes('#good-ref,'))
		assert.equal(qrs[0].value.split('#')[1].split(',').length, 5)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1032: hex close code is not fabricated into a verdict, stream reason is sanitized', async () => {
	const first = await qrClient()
	try {
		const closed = new Promise((resolve) => first.client.events.on('close', resolve))
		await pushNode(first.rig, { tag: 'failure', attrs: { from: '@s.whatsapp.net', reason: '0x191' } })
		const info = await closed
		assert.equal(info.code, 500, '0x191 must not read as 401')
	} finally {
		await first.client.end().catch(() => {})
		await first.rig.close()
	}

	const second = await qrClient()
	try {
		const closed = new Promise((resolve) => second.client.events.on('close', resolve))
		await pushNode(second.rig, {
			tag: 'stream:error',
			attrs: { from: '@s.whatsapp.net', code: '0x203' },
			content: [{ tag: 'conflict\ninjected', attrs: {} }]
		})
		const info = await closed
		assert.equal(info.code, 500, '0x203 must not read as 515')
		assert.equal(info.reason, 'stream-error-unknown')
	} finally {
		await second.client.end().catch(() => {})
		await second.rig.close()
	}
})

// ---------------------------------------------------------------- HB-1033

test('HB-1033: switching to scan starts the QR chain over refs queued in code mode', async () => {
	const { rig, client, qrs } = await qrClient()
	try {
		client.session.switchPairingChannel('code')
		assert.equal(client.session.state(), 'awaiting-code')
		await pushNode(rig, pairDeviceStanza('Q1', ['queued-ref']))
		await new Promise((resolve) => setTimeout(resolve, 120))
		assert.equal(qrs.length, 0, 'no QR while the code channel is active')
		client.session.switchPairingChannel('scan')
		await waitFor(() => qrs.length >= 1, 'QR after switching to scan')
		assert.ok(qrs[0].value.includes('#queued-ref,'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ------------------------------------------------------------- HB-520 add. 2

test('HB-520 add. 2: an iq error reply carrying a count child does not skip replenishment', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'digest') {
				return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			}

			if (child === 'count') {
				return {
					tag: 'iq',
					attrs: { id: node.attrs.id, type: 'error', from: '@s.whatsapp.net' },
					content: [
						{ tag: 'count', attrs: { value: '50' } },
						{ tag: 'error', attrs: { code: '500' } }
					]
				}
			}

			return replyIq(node)
		}
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredCreds(),
		reconnect: { enabled: false }
	})
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	try {
		await client.connect()
		// Connect + digest + bundle generation legitimately
		// take seconds under load; the wait only bounds a
		// wedged flow.
		await waitFor(() => uploads.length >= 1, 'prekeys.upload outcome', 30000)
		assert.equal(uploads[0].status, 'uploaded')
		assert.ok(
			rig.receivedNodes.some(
				(node) =>
					node.tag === 'iq' &&
					node.attrs?.xmlns === 'encrypt' &&
					node.attrs?.type === 'set' &&
					Array.isArray(node.content) &&
					node.content.some((child) => child.tag === 'registration')
			),
			'upload stanza sent despite the error-carried count'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

// ------------------------------------------------------------ HB-1018 add. 22

test('HB-1018 add. 22: control bytes are refused on pairing identifiers and node-error text is capped', async () => {
	const ephemeral = new Uint8Array(32)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '628\u0000\u0001', code: 'ABCD1234', ephemeralPublicKey: ephemeral }),
		(err) => err.code === 'session/bad-pairing-phone'
	)
	assert.throws(
		() => buildPairingCompanionHelloNode({ phone: '628123456789', code: 'ABCD\u007f234', ephemeralPublicKey: ephemeral }),
		(err) => err.code === 'session/bad-pairing-code'
	)
	assert.throws(
		() => buildCompanionFinishNode('ref\u0000\u001f'),
		(err) => err.code === 'session/bad-pairing-ref'
	)
	const classified = classifyNodeError({ code: '500\u0000', text: `boom\ninjected ${'x'.repeat(200_000)}` })
	assert.ok(classified)
	assert.ok(!classified.message.includes('\n'), 'no newline reaches the error message')
	assert.ok(classified.message.length < 400, 'error text is capped')
	assert.ok(!String(classified.context?.stanzaCode ?? '').includes('\u0000'))
	// Client-side guards: onNode tag and challenge value.
	const client = createClient({ url: 'ws://127.0.0.1:1', reconnect: { enabled: false } })
	try {
		assert.throws(
			() => client.session.onNode('iq\u0000', () => {}),
			(err) => err.code === 'session/bad-node-handler'
		)
		assert.throws(
			() => client.session.supplyChallenge({ kind: 'qr', value: 'abc\u0000\u0001' }),
			(err) => err.code === 'session/bad-challenge'
		)
	} finally {
		await client.end().catch(() => {})
	}
})

// ------------------------------------------------------------- HB-1004 add. 59

test('HB-1004 add. 59: waiting info handed to onWaiting and the getter is a copy', async () => {
	let closeHandler
	let releaseSleep
	const waitingSeen = []
	const socket = {
		events: {
			on: (event, handler) => {
				if (event === 'close') {
					closeHandler = handler
				}

				return () => {}
			}
		},
		connect: async () => {},
		end: async () => {}
	}
	const manager = createReconnectManager({
		connect: () => socket,
		antiBan: { threshold: 1, cooldownMs: 60_000, windowMs: 60_000 },
		sleep: () =>
			new Promise((resolve) => {
				releaseSleep = resolve
			}),
		onWaiting: (info) => {
			waitingSeen.push(info)
			info.cooldownMs = 1
			info.resumesAt = 0
		}
	})
	try {
		await manager.start()
		closeHandler({ code: 503, unexpected: true })
		await waitFor(() => manager.waiting !== undefined, 'waiting state')
		assert.equal(waitingSeen.length, 1)
		assert.equal(manager.waiting.cooldownMs, 60_000, 'host mutation does not rewrite manager state')
		assert.ok(manager.waiting.resumesAt > Date.now())
		const copy = manager.waiting
		copy.cooldownMs = 2
		assert.equal(manager.waiting.cooldownMs, 60_000, 'getter hands out a copy')
	} finally {
		releaseSleep?.()
		await manager.dispose()
	}
})

// -------------------------------------------------------------- HB-676 add. 33

test('HB-676 add. 33: an instantly-resolving sleep cannot spin the reconnect loop forever', async () => {
	const giveUps = []
	let attempts = 0
	const manager = createReconnectManager({
		connect: () => {
			attempts += 1
			throw new Error('factory always fails')
		},
		sleep: async () => {},
		onGiveUp: (code) => giveUps.push(code)
	})
	try {
		await manager.start()
		await waitFor(() => giveUps.length >= 1, 'give-up after the instant-wait cap', 3000)
		assert.ok(attempts < 100, `attempts bounded, got ${attempts}`)
		assert.equal(manager.running, false)
	} finally {
		await manager.dispose()
	}
})

// ------------------------------------------------------------- HB-1012 add. 1

test('HB-1012 add. 1: stalled version body, discard, and fetch itself settle at the timeout', async () => {
	const stalledReader = await fetchLatestWaWebVersion({
		timeoutMs: 50,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			text: async () => '',
			body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) }
		})
	})
	assert.equal(stalledReader.isLatest, false)

	const stalledDiscard = await fetchLatestWaWebVersion({
		timeoutMs: 50,
		fetchImpl: async () => ({
			ok: false,
			status: 500,
			text: async () => '',
			body: { cancel: () => new Promise(() => {}) }
		})
	})
	assert.equal(stalledDiscard.isLatest, false)

	const stalledFetch = await fetchLatestWaWebVersion({
		timeoutMs: 50,
		fetchImpl: () => new Promise(() => {})
	})
	assert.equal(stalledFetch.isLatest, false)
})

// -------------------------------------------------------------- HB-982 add. 15

test('HB-982 add. 15: oversized socket/pairing material is refused before materialization', () => {
	assert.throws(
		() => normalizeKeyMaterial('A'.repeat(4_000_000), 32, 'identityKey.public'),
		(err) => err.code === 'session/bad-key-material' && err.context?.actual === 4_000_000
	)
	assert.throws(
		() => normalizeKeyMaterial(new Uint8Array(4_000_000), 32, 'identityKey.public'),
		(err) => err.code === 'session/bad-key-material' && err.context?.actual === 4_000_000
	)
	assert.throws(
		() => normalizePairingPhone(`${' '.repeat(1_000_000)}628123456789`),
		(err) => err.code === 'session/bad-pairing-phone'
	)
	assert.equal(pairingRefsEqual('x'.repeat(1_000_000), 'x'.repeat(1_000_000)), false)
	// Attribute bags: the cap is judged by key count before any value
	// getter is read.
	let reads = 0
	const attrs = {}
	for (let i = 0; i < 40_000; i += 1) {
		Object.defineProperty(attrs, `a${i}`, {
			enumerable: true,
			get: () => {
				reads += 1
				return 'v'
			}
		})
	}

	assert.throws(
		() => encodeNode({ tag: 'iq', attrs }),
		(err) => err.code === 'codec/list-too-large'
	)
	assert.equal(reads, 0, 'no attribute value was read before the cap verdict')
})

// ------------------------------------------------------------- HB-1004 add. 65

test('HB-1004 add. 65: a large reassembler chunk is copied, post-push mutation cannot rewrite the frame', () => {
	const reassembler = new FrameReassembler()
	try {
		const payloadLength = 8997
		const chunk = new Uint8Array(8500)
		chunk[0] = (payloadLength >> 16) & 0xff
		chunk[1] = (payloadLength >> 8) & 0xff
		chunk[2] = payloadLength & 0xff
		chunk[3] = 0x11
		assert.deepEqual(reassembler.push(chunk), [])
		chunk[3] = 0xee
		const frames = reassembler.push(new Uint8Array(500))
		assert.equal(frames.length, 1)
		assert.equal(frames[0][0], 0x11)
	} finally {
		reassembler.dispose()
	}
})

// -------------------------------------------------------------- HB-676 add. 35

test('HB-676 add. 35: a throwing setTimer does not poison the save chain or lose the rollback', async () => {
	let current = normalizeCredentials({
		identityKey: genuineB64Pair(),
		noiseKey: genuineB64Pair(),
		registrationId: 42
	})
	let saves = 0
	const unhandled = []
	const onUnhandled = (err) => unhandled.push(err)
	process.on('unhandledRejection', onUnhandled)
	const manager = new PairingCodeManager({
		port: {
			query: async () => ({
				tag: 'iq',
				attrs: { type: 'result' },
				content: [
					{
						tag: 'link_code_companion_reg',
						attrs: { stage: 'companion_hello' },
						content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01') }]
					}
				]
			}),
			sendNode: () => {}
		},
		host: {
			getCreds: () => current,
			setCreds: (creds) => {
				current = creds
			},
			saveCreds: async () => {
				saves += 1
			},
			isRegistered: () => false
		},
		setTimer: () => {
			throw new Error('timer-boom')
		},
		clearTimer: () => {}
	})
	try {
		await assert.rejects(
			() => manager.requestPairingCode('628123456789'),
			(err) => err.name === 'SessionError'
		)
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.ok(saves >= 2, `rollback save reached the host, saves=${saves}`)
		assert.equal(manager.hasPendingPairing, false)
		assert.deepEqual(unhandled, [])
	} finally {
		process.off('unhandledRejection', onUnhandled)
		await manager.dispose().catch(() => {})
	}
})

// -------------------------------------------------------------- HB-895 add. 8

test('HB-895 add. 8: malformed provider returns fail the upload structured, nothing is fabricated', async () => {
	const validBundle = (preKeys) => ({
		signedPreKey: {
			keyId: 7,
			keyPair: { publicKey: new Uint8Array(32).fill(3), privateKey: new Uint8Array(32).fill(4) },
			signature: new Uint8Array(64).fill(5)
		},
		preKeys,
		signedPreKeyChanged: false
	})
	const validPreKey = { keyId: 11, keyPair: { publicKey: new Uint8Array(32).fill(6), privateKey: new Uint8Array(32) } }
	const variants = [
		['null preKey entry', { bundle: validBundle([null]) }],
		['bad preKey keyId', { bundle: validBundle([{ ...validPreKey, keyId: 'x' }]) }],
		['short preKey publicKey', { bundle: validBundle([{ keyId: 11, keyPair: { publicKey: new Uint8Array(3) } }]) }],
		['empty preKeys', { bundle: validBundle([]) }],
		['string registrationId', { bundle: validBundle([validPreKey]), registrationId: '4242' }],
		['negative registrationId', { bundle: validBundle([validPreKey]), registrationId: -1 }],
		['short identity', { bundle: validBundle([validPreKey]), identity: { publicKey: new Uint8Array(3), privateKey: new Uint8Array(32) } }],
		['null identity', { bundle: validBundle([validPreKey]), identity: null }],
		[
			'sync-throwing registrationId',
			{
				bundle: validBundle([validPreKey]),
				registrationIdImpl: () => {
					throw new Error('provider boom')
				}
			}
		]
	]
	for (const [label, variant] of variants) {
		const rig = await startFakeServer({
			script: (node) => {
				if (node.tag !== 'iq' || !node.attrs?.id) {
					return undefined
				}

				const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
				if (child === 'digest') {
					return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
				}

				if (child === 'count') {
					return replyIq(node, [{ tag: 'count', attrs: { value: '0' } }])
				}

				return replyIq(node)
			}
		})
		// HB-789 add. 4: full provider surface; the variant's malformed returns are the rig's.
		const signalProvider = stubSignalProvider({
			ownPreKeyBundle: async ({ oneTimeCount }) =>
				oneTimeCount === 0 ? validBundle([]) : variant.bundle,
			registrationId: variant.registrationIdImpl ?? (async () => variant.registrationId ?? 4242),
			identityKeyPair: async () =>
				'identity' in variant ? variant.identity : { publicKey: new Uint8Array(32).fill(9), privateKey: new Uint8Array(32) }
		})
		const client = createClient({
			url: rig.url,
			certRootPublicKey: rig.rootPublicKey,
			certRootSerial: 0,
			initialCreds: registeredCreds(),
			signalProvider,
			reconnect: { enabled: false }
		})
		const uploads = []
		client.events.on('prekeys.upload', (payload) => uploads.push(payload))
		try {
			await client.connect()
			await waitFor(() => uploads.length >= 1, `upload outcome for ${label}`)
			assert.equal(uploads[0].status, 'failed', label)
			assert.equal(uploads[0].code, 'session/prekey-bundle-failed', label)
			assert.equal(
				rig.receivedNodes.some(
					(node) =>
						node.tag === 'iq' &&
						node.attrs?.xmlns === 'encrypt' &&
						node.attrs?.type === 'set' &&
						Array.isArray(node.content) &&
						node.content.some((child) => child.tag === 'registration')
				),
				false,
				`no upload stanza for ${label}`
			)
		} finally {
			await client.end().catch(() => {})
			await rig.close()
		}
	}
})

// ------------------------------------------------------------- HB-1018 add. 26

test('HB-1018 add. 26: control bytes in me.id and pairingCode are refused at the creds boundary', () => {
	const identityPair = genuineB64Pair()
	const noisePair = genuineB64Pair()
	const base = () => ({
		identityKey: identityPair,
		noiseKey: noisePair,
		registrationId: 42
	})
	assert.throws(
		() => normalizeCredentials({ ...base(), me: { id: '123\u0000@s.whatsapp.net' } }),
		(err) => err.code === 'session/bad-credentials'
	)
	assert.throws(
		() => normalizeCredentials({ ...base(), pairingCode: 'ABCD\u007f1234' }),
		(err) => err.code === 'session/bad-credentials'
	)
	// Batch 3.0.32 integration (HB-974 addendum 85): the
	// healthy control's `me` + pairingCode is a provisional
	// set (HB-611), so it carries its ephemeral pair — a
	// code alone beside a `me` now refuses at coherence.
	const good = normalizeCredentials({ ...base(), me: { id: '628123@s.whatsapp.net' }, pairingCode: 'ABCD1234', pairingEphemeralKeyPair: genuineB64Pair() })
	assert.equal(good.me.id, '628123@s.whatsapp.net')
})

// ------------------------------------------------------------- HB-1004 add. 69

test('HB-1004 add. 69: shadowed Uint8Array length claims are judged by intrinsic length in creds', () => {
	const shadow = (actual, claimed) => {
		const bytes = new Uint8Array(actual)
		Object.defineProperty(bytes, 'length', { value: claimed })
		Object.defineProperty(bytes, 'byteLength', { value: claimed })
		return bytes
	}
	// Actual 1 byte claiming 32: refused with the real length.
	assert.throws(
		() => normalizeKeyMaterial(shadow(1, 32), 32, 'advSecretKey'),
		(err) => err.code === 'session/bad-key-material' && err.context?.actual === 1
	)
	const identityPair = genuineB64Pair()
	const noisePair = genuineB64Pair()
	const base = () => ({
		identityKey: identityPair,
		noiseKey: noisePair,
		registrationId: 42
	})
	assert.throws(
		() => normalizeCredentials({ ...base(), advSecretKey: shadow(1, 32) }),
		(err) => err.code === 'session/bad-key-material'
	)
	// Actual 2 MiB claiming 10: structured refusal, never a raw RangeError.
	assert.throws(
		() => normalizeCredentials({ ...base(), accountDetails: shadow(2 * 1024 * 1024, 10) }),
		(err) => err.code === 'session/bad-credentials'
	)
	assert.throws(
		() => normalizeCredentials({ ...base(), pairingCodeRef: shadow(1024 * 1024 + 1, 10) }),
		(err) => err.code === 'session/bad-credentials'
	)
	// Snapshot path: requirePairShape judges intrinsic length too.
	const creds = normalizeCredentials(base())
	const forged = {
		...creds,
		identityKey: { publicKey: shadow(1, 32), privateKey: creds.identityKey.privateKey }
	}
	assert.throws(
		() => snapshotCredentials(forged),
		(err) => err.code === 'session/bad-credentials'
	)
	// Control: an honest 32-byte array still normalizes and snapshots.
	assert.equal(normalizeKeyMaterial(new Uint8Array(32).fill(1), 32, 'k').length, 32)
	assert.equal(snapshotCredentials(creds).identityKey.publicKey.length, 32)
})
