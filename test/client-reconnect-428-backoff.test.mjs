// client-reconnect-428-backoff.test.mjs —
// production storm (2026-12-26): Tenka on 3.1.10 logged
// thousands of TERHUBUNG banners with close code 428 in
// sub-second bursts. The client reset its reconnect
// backoff attempt count on every successful open (only a
// 515 burst kept it), so a session that opened and was
// dropped at once always reconnected at the base delay
// and escalation never happened — the client-layer twin
// of the WsTransport gap fix1456 closed. The reset is now
// earned only by a session that outlived the stability
// floor; short-lived sessions escalate.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { payloadIsLogin } from './helpers/login-payload.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: 4_102_444_800, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: 4_102_444_800, key: serverIdentity.publicKey })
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
			throw new Error(`fake transport cannot send while ${this._state}`)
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

				const finish = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode({ tag: 'success', attrs: { t: '1700000000' }, content: [] }))))
				}

				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			if (node.tag === 'iq' && node.attrs?.id) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }))))
			}
		}
	}

	drop428() {
		this._state = 'closed'
		setImmediate(() => {
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 428, reason: 'connection closed', unexpected: true })
			}
		})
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
		setImmediate(() => {
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		})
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

test('428 storm: short-lived sessions escalate the client reconnect backoff instead of resetting at base', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity) }
	const holder = { transport: undefined }
	const arrivals = []
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: true, backoff: { baseMs: 50, factor: 6, maxMs: 10_000 } },
		transportFactory: () => {
			arrivals.push(Date.now())
			holder.transport = new FakeTransport(rig)
			return holder.transport
		}
	})
	try {
		await client.connect()
		const drops = []
		for (let cycle = 1; cycle <= 3; cycle += 1) {
			await waitFor(() => client.session.state() === 'registered', `registered cycle ${cycle}`, 8000)
			drops.push(Date.now())
			holder.transport.drop428()
			await waitFor(() => arrivals.length > cycle, `reconnect attempt ${cycle + 1}`, 8000)
		}

		const gaps = drops.map((at, i) => arrivals[i + 1] - at)
		// Scheduled delays 50, 300, 1800 on top of the
		// handshake overhead each gap already carries.
		// Absolute floors, not gap-to-gap diffs: handshake
		// overhead varies by more than the first escalation
		// step under load. Pre-fix every gap stays at base.
		assert.ok(gaps[1] >= 250, `second retry escalates past base (gaps ${gaps.join(',')}ms)`)
		assert.ok(gaps[2] >= 1500, `third retry escalates further (gaps ${gaps.join(',')}ms)`)
		assert.ok(gaps[2] > gaps[1] + 1000, `third retry escalates further (gaps ${gaps.join(',')}ms)`)
	} finally {
		await client.end().catch(() => {})
	}
})
