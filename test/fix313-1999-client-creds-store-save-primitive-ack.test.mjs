// fix1999 (HB-1015 addendum 90): storeSaveAcked judged only
// false/null, so a creds store answering any other non-void
// ack without saving counted as landed and pairing promoted
// to registered over credentials a restart would lose. The
// contract is Promise<void>: void is the only lawful ack,
// every other answer rejects session/creds-save-failed with
// no landing noted. Fully offline.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4_102_444_800
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (condition, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) return
		await sleep(5)
	}
	throw new Error(`timed out waiting for ${label}`)
}

// The client's timers are deliberately unref'd; hold a
// ref'd keepalive for each test's duration.
const withKeepalive = async (body) => {
	const keepalive = setInterval(() => {}, 500)
	try {
		await body()
	} finally {
		clearInterval(keepalive)
	}
}

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		// Async-send scripting: 'resolve' returns a
		// fulfilled promise after processing;
		// 'reject-next' rejects the next post-handshake
		// send without delivering it; 'reject-handshake'
		// rejects the first flight.
		asyncSendMode: 'resolve'
	}
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({
			identity: rig.serverIdentity,
			prologue: STREAM_HEADER,
			certChain: rig.certChain
		})
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		this.disposeCalls = 0
		if (rig.useTracked) {
			this.sendTracked = async () => rig.trackedAck
		}
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
		return this.rig.connectAck
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		if (this.rig.asyncSendMode === 'reject-handshake' && !this.introChecked) {
			return Promise.reject(new Error('the socket write failed'))
		}

		if (this.rig.asyncSendMode === 'reject-next' && this.cipher) {
			this.rig.asyncSendMode = 'resolve'
			return Promise.reject(new Error('the socket write failed'))
		}

		if (this.rig.asyncSendMode === 'ack-false-handshake' && !this.introChecked) {
			return false
		}

		if (this.rig.asyncSendMode === 'ack-false-next' && this.cipher) {
			this.rig.asyncSendMode = 'resolve'
			return false
		}

		if (this.rig.asyncSendMode === 'ack-null-next' && this.cipher) {
			this.rig.asyncSendMode = 'resolve'
			return Promise.resolve(null)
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
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}

				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
		}

		return Promise.resolve()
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
		this.disposeCalls += 1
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

const makeClient = (rig, extra = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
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

const makeStore = (scripted) => {
	const inner = new MemoryCredsStore()
	return {
		load: () => inner.load(),
		save: async (creds) => {
			if (scripted) return scripted.ack
			await inner.save(creds)
			return undefined
		},
		inner
	}
}

for (const [label, ack] of [...ACK_CASES, ['object', {}]]) {
	test(`fix1999: a creds-store save ack of ${label} refuses creds-save-failed, no promotion`, async () => {
		await withKeepalive(async () => {
			const rig = makeRig()
			const store = makeStore({ ack })
			const { client } = makeClient(rig, { credsStore: store })
			try {
				await client.connect()
				assert.equal(client.session.state(), 'awaiting-scan')
				await assert.rejects(client.completePairing(registeredRaw()), (err) => err?.code === 'session/creds-save-failed')
				assert.notEqual(client.session.state(), 'registered', 'no promotion over an unwritten store')
				assert.equal((await store.inner.load())?.me, undefined, 'nothing landed in the store')
			} finally {
				await client.end().catch(() => {})
			}
		})
	})
}

test('fix1999 control: a storing save with a void ack promotes and persists', async () => {
	await withKeepalive(async () => {
		const rig = makeRig()
		const store = makeStore(undefined)
		const { client } = makeClient(rig, { credsStore: store })
		try {
			await client.connect()
			const raw = registeredRaw()
			await client.completePairing(raw)
			assert.equal(client.session.state(), 'registered')
			assert.equal((await store.inner.load()).me.id, raw.me.id)
		} finally {
			await client.end().catch(() => {})
		}
	})
})
