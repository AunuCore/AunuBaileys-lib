// fix2000 (HB-1015 addendum 91): runPairingWindowWrite
// judged only false/null, so a pairing-window write
// answering a primitive or array ack without persisting
// counted as landed exactly like void — landedSeq advanced
// and a late stale write even drew the repair re-persist.
// A primitive/array ack now takes the throw path
// (session/creds-save-failed, operation savePairingWindow);
// void and object acks stay lawful landings. Fully offline.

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


const runScenario = async (firstAck) => {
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
				if (!firstAck.stores) {
					return firstAck.ack
				}
			}
			storedWindow = { ...window }
			landed.push({ ...window })
			return undefined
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
		await waitFor(() => landed.length >= 1 && landed.at(-1).attempts >= 2, 'second window write lands')
		await client.end()
		await sleep(150)
		const callsBeforeRelease = writeCalls
		releaseFirst()
		await sleep(400)
		return { callsBeforeRelease, writeCalls, storedWindow }
	} finally {
		await client.end().catch(() => {})
	}
}

const ACK_CASES = [
	['zero', 0],
	['empty-string', ''],
	['err-string', 'ERR'],
	['true', true],
	['nan', Number.NaN],
	['array', []],
	['false', false],
	['null', null]
]

for (const [label, ack] of ACK_CASES) {
	test(`fix2000: a late savePairingWindow ack of ${label} lands nothing and draws no repair`, async () => {
		const { callsBeforeRelease, writeCalls, storedWindow } = await runScenario({ ack, stores: false })
		assert.equal(writeCalls, callsBeforeRelease, 'no repair re-persist behind a refused write')
		assert.ok(storedWindow.attempts >= 2, 'the landed budget stands')
	})
}

test('fix2000 control: a late void write still draws the repair', async () => {
	const { callsBeforeRelease, writeCalls, storedWindow } = await runScenario({ ack: undefined, stores: true })
	assert.ok(writeCalls > callsBeforeRelease, 'the stale landing re-persists the newest window')
	assert.ok(storedWindow.attempts >= 2)
})

test('fix2000 control: a late object ack still counts as landed and draws the repair', async () => {
	const { callsBeforeRelease, writeCalls, storedWindow } = await runScenario({ ack: {}, stores: false })
	assert.ok(writeCalls > callsBeforeRelease, 'the lawful object ack lands and re-persists')
	assert.ok(storedWindow.attempts >= 2)
})
