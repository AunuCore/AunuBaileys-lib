// HB-1035 addendum 22 (batch 3.0.23 item 104): post-login
// housekeeping launches from the server success stanza, not
// from handshake completion. The recorded healthy flow sends
// no stanza before success; the pre-success window the old
// validation-ok trigger opened is where the server closed
// registered sessions that carried a held login. Pre-fix,
// every housekeeping stanza below leaves before success.
import { test } from 'node:test'
import assert from 'node:assert/strict'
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

const FAR_FUTURE = 4_102_444_800

const waitFor = async (predicate, label, timeoutMs = 30_000) => {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		if (predicate()) {
			return
		}

		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${label}`)
		}

		await new Promise((resolve) => setTimeout(resolve, 15))
	}
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
		receivedPlain: [],
		earlyStanzas: [],
		transport: undefined,
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.id) {
				const first = Array.isArray(node.content) ? node.content[0] : undefined
				const content =
					first?.tag === 'digest'
						? [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }]
						: first?.tag === 'count'
							? [{ tag: 'count', attrs: { value: '50' } }]
							: first?.tag === 'props'
								? [{ tag: 'props', attrs: { hash: 'hash-1' } }]
								: []
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? 's.whatsapp.net' }, content }
			}

			return undefined
		}
	}
}

class SyncTransport {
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
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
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

				this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				for (const stanza of this.rig.earlyStanzas) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(stanza))))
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

	deliver(bytes) {
		for (const handler of [...this.dataHandlers]) {
			handler(bytes)
		}
	}

	deliverStanza(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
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

const rawPair = () => {
	const pair = generateX25519KeyPair()
	return { public: pair.publicKey, private: pair.privateKey }
}

const makeClient = (rig) =>
	createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			rig.transport = new SyncTransport(rig)
			return rig.transport
		},
		initialCreds: {
			identityKey: rawPair(),
			noiseKey: rawPair(),
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		reconnect: { enabled: false }
	})

const successStanza = () => ({ tag: 'success', attrs: { t: '1700000000' }, content: [] })

const housekeepingSeen = (rig) =>
	rig.receivedPlain.some(
		(node) =>
			(node.tag === 'iq' && node.attrs?.xmlns === 'abt') ||
			node.tag === 'presence' ||
			(node.tag === 'ib' && Array.isArray(node.content) && node.content[0]?.tag === 'unified_session')
	)

test('HB-1035 add. 22: no housekeeping stanza leaves before the success stanza', async () => {
	const rig = makeRig()
	const client = makeClient(rig)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await settle(400)
		assert.equal(rig.receivedPlain.length, 0, 'nothing is sent in the pre-success window')
		rig.transport.deliverStanza(successStanza())
		await waitFor(() => housekeepingSeen(rig), 'housekeeping after success')
		await waitFor(
			() => rig.receivedPlain.some((node) => node.tag === 'presence' && node.attrs?.type === 'available'),
			'presence after success'
		)
		await waitFor(
			() => rig.receivedPlain.some((node) => node.tag === 'iq' && node.attrs?.xmlns === 'passive'),
			'passive after success'
		)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1035 add. 22: a success that never arrives leaves no orphan queries', async () => {
	const rig = makeRig()
	const client = makeClient(rig)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await settle(800)
		assert.equal(rig.receivedPlain.length, 0, 'no housekeeping query is parked or sent without success')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1035 add. 22: an early-frame success launches housekeeping at open', async () => {
	const rig = makeRig()
	rig.earlyStanzas = [successStanza()]
	const client = makeClient(rig)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await waitFor(() => housekeepingSeen(rig), 'housekeeping from the early success witness')
	} finally {
		await client.end().catch(() => {})
	}
})
