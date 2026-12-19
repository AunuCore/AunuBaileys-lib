// Shared offline rig for the fix326-b2 client tests (batch
// 3.0.26, cluster B2-client): a Noise-responder fake transport
// in the client.test.mjs shape, extended with a server-push
// sendNode, a scriptable sendTracked write delay, and a
// received-stanza ledger so ack/presence assertions read what
// the client actually put on the wire. No network.

import { createClient } from '../../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../../dist/esm/kernel/session/index.js'
import { payloadIsLogin, SUCCESS_STANZA } from './login-payload.mjs'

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

export const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		// Reply script for client stanzas. HB-1035 addendum
		// 57: housekeeping establishment is sequential, so
		// the rig answers iq queries generically (count,
		// digest, plain results) instead of parking the
		// chain behind a query timeout.
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				const child = Array.isArray(node.content) ? node.content[0] : undefined
				if (node.attrs.xmlns === 'encrypt' && child?.tag === 'count') {
					return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [{ tag: 'count', attrs: { value: '30' } }] }
				}
				if (node.attrs.xmlns === 'encrypt' && child?.tag === 'digest') {
					return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [{ tag: 'digest', attrs: {}, content: new Uint8Array(32) }] }
				}
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: 's.whatsapp.net' }, content: [] }
			}
			return undefined
		},
		// Tracked-write scripting: milliseconds each sendTracked
		// write waits before landing, or a gate promise.
		trackedDelayMs: 0,
		trackedGate: undefined,
		trackedWrites: 0
	}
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
		this.rig.connectCount += 1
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
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}

				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	async sendTracked(data) {
		this.rig.trackedWrites += 1
		if (this.rig.trackedGate !== undefined) {
			await this.rig.trackedGate
		} else if (this.rig.trackedDelayMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, this.rig.trackedDelayMs))
		}

		this.send(data)
	}

	/** Push one server stanza to the client through the encrypted channel. */
	sendNode(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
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

	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1006, reason: 'gone', unexpected: true })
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

export const registeredRaw = (overrides = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '628123456789@s.whatsapp.net', name: 'Rig User' },
		...overrides
	}
}

export const makeClient = (rig, extra = {}) => {
	const holder = { transport: undefined, transports: [] }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			holder.transports.push(holder.transport)
			return holder.transport
		},
		reconnect: { enabled: false },
		...extra
	})
	return { client, holder }
}

export const waitFor = async (condition, label, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Ack stanzas the client sent for one stanza id, from the rig ledger. */
export const acksFor = (rig, id) => rig.receivedPlain.filter((node) => node.tag === 'ack' && node.attrs?.id === id)

/**
 * Rig script answering every app-state fetch iq with patches
 * naming the missing key ids `getIds()` currently returns
 * (one patch per id, patch field 6 = keyId message). The
 * fold refuses the unheld keys, so the fetch reports them
 * missing and the client emits an app-state key request.
 */
export const missingKeyScript = (ProtoWriter, getIds) => (node) => {
	if (node.tag !== 'iq' || node.attrs?.xmlns !== 'w:sync:app:state') {
		return undefined
	}

	const sync = (node.content ?? []).find((child) => child.tag === 'sync')
	const requested = (sync?.content ?? []).filter((child) => child.tag === 'collection')
	const patches = getIds().map((id) => ({
		tag: 'patch',
		attrs: {},
		content: new ProtoWriter().bytesField(6, new ProtoWriter().bytesField(1, Buffer.from(id, 'utf8')).finish()).finish()
	}))
	const collections = requested.map((entry) => ({
		tag: 'collection',
		attrs: { name: entry.attrs.name },
		content: [{ tag: 'patches', attrs: {}, content: patches }]
	}))
	return {
		tag: 'iq',
		attrs: { type: 'result', id: node.attrs.id, from: 's.whatsapp.net' },
		content: [{ tag: 'sync', attrs: {}, content: collections }]
	}
}
