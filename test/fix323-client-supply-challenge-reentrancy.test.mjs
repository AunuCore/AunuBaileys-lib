// fix323-client-supply-challenge-reentrancy.test.mjs — HB-1033 addendum 2.
//
// supplyChallenge emitted 'qr'/'pairingCode' after transition()
// without re-checking the machine: a pairingState listener that
// switched the challenge channel (or started end()) during the
// synchronous 'challenge-reissued' emit still received the stale
// challenge afterwards — a QR the machine no longer awaited, or
// one from a closing client. The emit now acts on the state the
// machine is actually in after the transition (the addendum 1
// pattern).

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const FAR_FUTURE = 4_102_444_800

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error('fake transport not open')
		}

		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			decodeNode(this.cipher.decrypt(frame))
		}
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	async close() {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}
}

const startPairing = async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity) }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => new FakeTransport(rig),
		reconnect: { enabled: false }
	})
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	return client
}

test('HB-1033 add. 2: a listener switching to the code channel suppresses the stale QR', async () => {
	const client = await startPairing()
	try {
		const qrSeen = []
		const codeSeen = []
		client.events.on('qr', (payload) => qrSeen.push({ value: payload.value, state: client.session.state() }))
		client.events.on('pairingCode', (payload) => codeSeen.push(payload.code))
		client.events.on('pairingState', ({ event }) => {
			if (event === 'challenge-reissued' && client.session.state() === 'awaiting-scan') {
				client.switchPairingChannel('code')
			}
		})
		client.supplyChallenge({ kind: 'qr', value: 'QR-STALE' })
		assert.deepEqual(qrSeen, [], 'no QR is emitted into awaiting-code')
		assert.equal(client.session.state(), 'awaiting-code')
		// Control: the channel the listener chose still receives its challenge.
		client.supplyChallenge({ kind: 'code', value: 'CODE-1' })
		assert.deepEqual(codeSeen, ['CODE-1'])
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1033 add. 2: a listener starting end() suppresses the challenge emit', async () => {
	const client = await startPairing()
	try {
		const qrSeen = []
		let ending
		client.events.on('qr', (payload) => qrSeen.push(payload.value))
		client.events.on('pairingState', ({ event }) => {
			if (event === 'challenge-reissued') {
				ending = client.end()
			}
		})
		client.supplyChallenge({ kind: 'qr', value: 'QR-AFTER-END' })
		assert.deepEqual(qrSeen, [], 'no QR is emitted from a closing client')
		await ending
		assert.equal(client.session.state(), 'closed')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1033 add. 2 control: without a diverting listener the QR emits in awaiting-scan', async () => {
	const client = await startPairing()
	try {
		const qrSeen = []
		client.events.on('qr', (payload) => qrSeen.push({ value: payload.value, state: client.session.state() }))
		client.supplyChallenge({ kind: 'qr', value: 'QR-LIVE' })
		assert.deepEqual(qrSeen, [{ value: 'QR-LIVE', state: 'awaiting-scan' }])
	} finally {
		await client.end().catch(() => {})
	}
})
