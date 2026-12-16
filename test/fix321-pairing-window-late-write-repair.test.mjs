// fix321-pairing-window-late-write-repair.test.mjs — HB-949 add. 2.
// A pairing-window write abandoned by its bound landed late and
// regressed the stored attempt budget: the stale write refunded
// attempts the machine had already spent.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

// Transport whose server never answers the client hello: every
// connect attempt fails its handshake and spends pairing budget.
class SilentTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
		this.reassembler = new FrameReassembler()
		this.introChecked = false
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`silent transport cannot send while ${this._state}`)
		}
		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			chunk = chunk.subarray(STREAM_HEADER.length)
		}
		this.reassembler.push(chunk)
	}

	async close() {
		if (this._state === 'closed') {
			return
		}
		this._state = 'closed'
		setTimeout(() => {
			for (const handler of [...this.closeHandlers]) {
				handler({ code: 1000, reason: 'closed', unexpected: false })
			}
		}, 0)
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

const waitFor = async (condition, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

test('HB-949 add. 2: a late pairing-window landing cannot refund spent attempts', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = { serverIdentity, certChain: buildChain(rootPair, serverIdentity) }
	let storedWindow
	let writeCalls = 0
	const landed = []
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	const store = {
		async load() {
			return undefined
		},
		async save() {},
		async loadPairingWindow() {
			return storedWindow ? { ...storedWindow } : undefined
		},
		async savePairingWindow(window) {
			writeCalls += 1
			if (writeCalls === 1) {
				await firstGate
			}
			storedWindow = { ...window }
			landed.push({ ...window })
		}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => new SilentTransport(rig),
		credsStore: store,
		initialCreds: registeredRaw(),
		connectTimeoutMs: 80,
		credsLoadTimeoutMs: 50,
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await assert.rejects(() => client.connect(), (err) => err && err.code === 'session/handshake-timeout')
		// Write 1 (attempts: 1) is gated; the chain bound lets
		// write 2 land behind it.
		await waitFor(() => landed.length >= 1 && landed.at(-1).attempts >= 2, 'second window write lands')
		await client.end()
		await sleep(150)
		const attemptsAtEnd = storedWindow.attempts
		assert.ok(attemptsAtEnd >= 2, `expected a spent budget of at least 2, saw ${attemptsAtEnd}`)
		// The abandoned first write lands late.
		releaseFirst()
		await sleep(400)
		assert.equal(storedWindow.attempts, attemptsAtEnd, 'the late landing must not refund the spent budget')
	} finally {
		await client.end().catch(() => {})
	}
})
