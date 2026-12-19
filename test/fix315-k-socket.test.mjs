// fix315-k-socket.test.mjs — 3.0.15 regression tests (heartbeat
// run-2562, socket/pairing focus):
// - HB-992 add. 1: the anti-ban waiting path bypassed the
//   maxAttempts budget (cooldown+continue forever, onGiveUp
//   never fired).
// - HB-874 add. 2: queryServerPreKeyCount parsed the wire count
//   with loose Number() ('0x1e'/'3e1' fabricated 30 and skipped
//   replenishment).
// - HB-698 add. 21: FrameReassembler.dispose() retained the
//   buffered partial frame with no path to release it.
// Fully offline: fake sockets + an in-process noise rig.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient } from '../dist/esm/client/client.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { generateX25519KeyPair, xeddsaSign } from '../dist/esm/kernel/session/crypto.js'
import { FrameReassembler, NoiseResponder, STREAM_HEADER, frameMessage } from '../dist/esm/kernel/session/noise.js'
import { encodeCertificateDetails } from '../dist/esm/kernel/session/proto.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const runManager = async (code, antiBan) => {
	const sleeps = []
	let giveUps = 0
	let built = 0
	const mgr = createReconnectManager({
		maxAttempts: 3,
		...(antiBan !== undefined ? { antiBan } : {}),
		sleep: async (ms) => {
			sleeps.push(ms)
		},
		onGiveUp: () => {
			giveUps += 1
		},
		connect: () => {
			built += 1
			const n = built
			let closeHandler
			return {
				events: {
					on: (ev, h) => {
						if (ev === 'close') {
							closeHandler = h
						}

						return () => {}
					}
				},
				connect: async () => {
					if (n >= 9) {
						return
					}

					closeHandler?.({ unexpected: true, code })
					throw new Error('connect failed')
				},
				end: async () => {}
			}
		}
	})
	await mgr.start()
	const result = { attempts: mgr.attempts, giveUps, running: mgr.running, sleeps }
	await mgr.dispose()
	return result
}

test('HB-992 add. 1: anti-ban waiting still respects the maxAttempts budget', async () => {
	const antiBan = { threshold: 3, windowMs: 600000, cooldownMs: 12345 }
	const t1 = await runManager(503, antiBan)
	assert.equal(t1.attempts, 3, 'no attempts beyond the budget')
	assert.equal(t1.giveUps, 1, 'onGiveUp fires once the budget is spent')
	assert.equal(t1.running, false)
	const c1 = await runManager(500, antiBan)
	assert.equal(c1.attempts, 3)
	assert.equal(c1.giveUps, 1)
	const c2 = await runManager(503, false)
	assert.equal(c2.attempts, 3)
	assert.equal(c2.giveUps, 1)
})

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: 4102444800,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: 4102444800,
		key: serverIdentity.publicKey
	})
	return {
		intermediate: { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) },
		leaf: { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	}
}

const runCountCase = async (countValue) => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const responder = new NoiseResponder({ identity: serverIdentity, prologue: STREAM_HEADER, certChain: buildChain(rootPair, serverIdentity) })
	const reassembler = new FrameReassembler()
	let cipher
	let introChecked = false
	let stage
	let uploads = 0
	const dataHandlers = new Set()
	const emitData = (bytes) => {
		for (const h of [...dataHandlers]) {
			h(bytes)
		}
	}

	const transport = {
		state: 'idle',
		connect: async () => {
			transport.state = 'open'
		},
		send: (data) => {
			let chunk = new Uint8Array(data)
			if (!introChecked) {
				introChecked = true
				chunk = chunk.subarray(STREAM_HEADER.length)
			}

			for (const frame of reassembler.push(chunk)) {
				if (!cipher) {
					if (responder.peerIdentityKey === undefined && !stage) {
						stage = 'hello'
						emitData(frameMessage(responder.acceptClientHello(frame)))
						continue
					}

					const finish323 = responder.acceptClientFinish(frame)
					cipher = responder.transport()
					if (payloadIsLogin(finish323.clientPayload)) {
						emitData(frameMessage(cipher.encrypt(encodeNode(SUCCESS_STANZA))))
					}
					continue
				}

				const node = decodeNode(cipher.decrypt(frame))
				const id = node.attrs?.id
				let reply
				if (node.tag === 'iq' && node.attrs?.type === 'get') {
					reply = {
						tag: 'iq',
						attrs: { id, from: '@s.whatsapp.net', type: 'result', xmlns: 'encrypt' },
						content: [{ tag: 'count', attrs: { value: countValue } }]
					}
				} else if (node.tag === 'iq' && node.attrs?.type === 'set') {
					// HB-1023: the passive-active iq is also a set; only
					// encrypt sets are pre-key uploads.
					if (node.attrs?.xmlns === 'encrypt') {
						uploads += 1
					}
					reply = { tag: 'iq', attrs: { id, from: '@s.whatsapp.net', type: 'result', xmlns: node.attrs?.xmlns ?? 'encrypt' }, content: [] }
				}

				if (reply) {
					emitData(frameMessage(cipher.encrypt(encodeNode(reply))))
				}
			}
		},
		sendTracked: async (data) => {
			transport.send(data)
		},
		close: async () => {
			transport.state = 'closed'
		},
		dispose: () => {},
		onData: (h) => {
			dataHandlers.add(h)
			return () => dataHandlers.delete(h)
		},
		onClose: () => () => {},
		onError: () => () => {}
	}
	const pair = () => {
		const p = generateX25519KeyPair()
		return { public: p.publicKey, private: p.privateKey }
	}

	const client = createClient({
		url: 'ws://rig.invalid',
		transportFactory: () => transport,
		initialCreds: { identityKey: pair(), noiseKey: pair(), registrationId: 1234, me: { id: '628111:2@s.whatsapp.net', name: 'Rig' } },
		certRootPublicKey: rootPair.publicKey,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		reconnect: { enabled: false }
	})
	const uploadEvent = new Promise((resolve) => client.events.on('prekeys.upload', resolve))
	await client.connect()
	// Connect + init queries + digest + bundle generation
	// legitimately take seconds under load; the race only
	// bounds a wedged flow, it is not the assertion.
	const ev = await Promise.race([uploadEvent, new Promise((r) => setTimeout(() => r({ status: 'timeout' }), 30000))])
	const result = { status: ev.status, serverCount: ev.serverCount, uploads }
	await client.end()
	return result
}

test('HB-874 add. 2: non-decimal wire pre-key counts do not skip replenishment', async () => {
	const hex = await runCountCase('0x1e')
	assert.equal(hex.status, 'uploaded', 'hex count is unusable, upload proceeds')
	assert.equal(hex.uploads, 1)
	const exp = await runCountCase('3e1')
	assert.equal(exp.status, 'uploaded')
	assert.equal(exp.uploads, 1)
	const c3 = await runCountCase('30')
	// HB-976 addendum 4: this rig restores a stored identity with no
	// signed pre-key record, so the first bundle publishes the mint
	// even at a sufficient server count.
	assert.equal(c3.status, 'uploaded')
	assert.equal(c3.serverCount, 30)
	assert.equal(c3.uploads, 1)
	const c4 = await runCountCase('29')
	assert.equal(c4.status, 'uploaded')
	assert.equal(c4.serverCount, 29)
	const c5 = await runCountCase('garbage')
	assert.equal(c5.status, 'uploaded')
	assert.equal(c5.uploads, 1)
})

test('HB-698 add. 21: FrameReassembler.dispose() releases the partial frame', () => {
	const r = new FrameReassembler({ partialFrameTimeoutMs: 0 })
	const partial = new Uint8Array(3 + 1024 * 1024)
	partial[0] = 0x20
	r.push(partial)
	assert.ok(r.bufferedBytes > 1024 * 1024)
	r.dispose()
	assert.equal(r.bufferedBytes, 0, 'dispose drops the buffered partial frame')
	assert.throws(() => r.reset(), (err) => err.code === 'session/client-closed')
	const clean = new FrameReassembler({ partialFrameTimeoutMs: 0 })
	clean.push(frameMessage(Uint8Array.of(1, 2, 3)))
	clean.dispose()
	assert.equal(clean.bufferedBytes, 0)
})
