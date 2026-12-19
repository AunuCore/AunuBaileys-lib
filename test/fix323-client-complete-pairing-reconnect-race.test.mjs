// fix323-client-complete-pairing-reconnect-race.test.mjs — HB-750 addendum 3.
//
// completePairing guarded its save window with object identity on
// currentCreds, ahead of the registered branch. When the
// transport dropped mid-save and the reconnect promoted the same
// registration, the promotion's session-bookkeeping writes (the
// success abprops seed, the props hash persist) replaced the
// creds OBJECT with a snapshot of the same registration — and the
// identity guard read that promotion as a rollback, rejecting
// the completion with pairing-cancelled while the session stood
// registered and live. The guard now compares the registration
// identity (me.id + registration id + key fingerprint), and
// onRegistered announces once per connection.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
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

const findDescendant = (node, tag) => {
	if (!node || typeof node !== 'object') {
		return undefined
	}

	if (node.tag === tag) {
		return node
	}

	if (Array.isArray(node.content)) {
		for (const child of node.content) {
			const found = findDescendant(child, tag)
			if (found) {
				return found
			}
		}
	}

	return undefined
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
				// The reconnect login draws the recorded success
				// stanza, abprops included — its bookkeeping seed
				// is the creds-object replacement under test.
				if (this.rig.connectCount >= 2) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode({ tag: 'success', attrs: { abprops: 'hash-add3' } }))))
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

/** A creds store whose saves can be held at a gate while the race plays out. */
class GateStore extends MemoryCredsStore {
	constructor() {
		super()
		this.gate = undefined
		this.gateEntered = false
	}

	armGate() {
		this.gateEntered = false
		this.gate = new Promise((resolve) => {
			this.releaseGate = resolve
		})
	}

	release() {
		const release = this.releaseGate
		this.gate = undefined
		this.releaseGate = undefined
		release?.()
	}

	async save(creds) {
		if (this.gate) {
			this.gateEntered = true
			await this.gate
		}

		await super.save(creds)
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

test('HB-750 add. 3: bookkeeping replacement during a reconnect promotion is not a rollback', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = {
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		script: (node) => {
			const link = findDescendant(node, 'link_code_companion_reg')
			if (link?.attrs?.stage === 'companion_hello') {
				return {
					tag: 'iq',
					attrs: { ...node.attrs, type: 'result' },
					content: [
						{
							tag: 'link_code_companion_reg',
							attrs: {},
							content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-fix323', 'utf8') }]
						}
					]
				}
			}

			if (node.tag === 'iq' && node.attrs?.id) {
				const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
				const content =
					child === 'props'
						? [{ tag: 'props', attrs: { hash: 'hash-add3' } }]
						: child === 'digest'
							? [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }]
							: child === 'count'
								? [{ tag: 'count', attrs: { value: '50' } }]
								: []
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' }, content }
			}

			return undefined
		}
	}
	const store = new GateStore()
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		pairingMode: 'code',
		credsStore: store,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	const credsEvents = []
	client.events.on('creds', (payload) => credsEvents.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		await client.requestPairingCode('628123456789', 'ABCD1234')
		store.armGate()
		const completion = client.completePairing(registeredRaw()).then(
			() => null,
			(err) => err
		)
		await waitFor(() => store.gateEntered, 'the completion save is in flight')
		assert.equal(client.session.state(), 'validating')
		holder.transport.drop()
		await waitFor(() => client.session.state() === 'registered', 'the reconnect promotes the registration')
		await waitFor(() => client.session.creds()?.lastPropHash === 'hash-add3', 'the promotion bookkeeping replaces the creds object')
		store.release()
		const failure = await completion
		assert.equal(failure, null, `the completion resolves against its own promoted registration, got ${failure?.code ?? failure}`)
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.session.creds()?.me?.id, '6212345@s.whatsapp.net')
		assert.ok(credsEvents.length >= 1, 'the creds event fires for the completed pairing')
		// HB-1035 addendum 57: the props iq rides the sequential
		// establishment chain, so wait for it to land.
		await waitFor(
			() => rig.receivedPlain.some((node) => node.tag === 'iq' && Array.isArray(node.content) && node.content[0]?.tag === 'props'),
			'the housekeeping props iq'
		)
		const propsQueries = rig.receivedPlain.filter(
			(node) => node.tag === 'iq' && Array.isArray(node.content) && node.content[0]?.tag === 'props'
		)
		assert.equal(propsQueries.length, 1, 'onRegistered launches the housekeeping once per connection')
		const stored = await store.load()
		assert.equal(stored?.me?.id, '6212345@s.whatsapp.net')
	} finally {
		store.release()
		await client.end().catch(() => {})
	}
})

test('HB-750 add. 3 control: a completion without a drop resolves and registers', async () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const rig = {
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		script: (node) => {
			const link = findDescendant(node, 'link_code_companion_reg')
			if (link?.attrs?.stage === 'companion_hello') {
				return {
					tag: 'iq',
					attrs: { ...node.attrs, type: 'result' },
					content: [
						{
							tag: 'link_code_companion_reg',
							attrs: {},
							content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-fix323', 'utf8') }]
						}
					]
				}
			}

			if (node.tag === 'iq' && node.attrs?.id) {
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: node.attrs.to ?? '@s.whatsapp.net' }, content: [] }
			}

			return undefined
		}
	}
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0,
		pairingMode: 'code',
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		transportFactory: () => new FakeTransport(rig),
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		await client.requestPairingCode('628123456789', 'ABCD1234')
		await client.completePairing(registeredRaw())
		assert.equal(client.session.state(), 'registered')
		assert.equal(client.session.creds()?.me?.id, '6212345@s.whatsapp.net')
	} finally {
		await client.end().catch(() => {})
	}
})
