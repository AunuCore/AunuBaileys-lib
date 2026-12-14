// fix320-g34.test.mjs — batch 3.0.20 group G34 regressions:
// HB-1040, an in-process reconnect while a pairing-code pairing is
// still pending composed a LOGIN payload from the provisional `me`
// the pairing-code request had staged, so the pairing could never
// complete on that connection. The provisional identity is a
// placeholder the server has never acknowledged: credentials
// carrying any provisional pairing marker must compose a
// REGISTRATION payload (and the handshake must build the
// registration material for them), exactly like credentials with
// no identity at all. Trials mirror the run-2738 adjudication
// probe and fail without the fix; controls pin the login and
// plain-registration behaviour that must not change. Fully
// offline against the fake-transport rig.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { composeClientPayload, createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	STREAM_HEADER,
	decodeClientPayload,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const waitFor = async (predicate, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await tick(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

// ---- composer trials ---------------------------------------------------------

const kp = () => ({ privateKey: new Uint8Array(32).fill(7), publicKey: new Uint8Array(32).fill(9) })

const baseCreds = () => ({
	noiseKey: kp(),
	identityKey: kp(),
	registrationId: 1234,
	signedIdentityKey: kp(),
	signedPreKey: { keyId: 1, keyPair: kp(), signature: new Uint8Array(64).fill(3) }
})

const registrationMaterial = () => ({
	signedPreKey: { keyId: 1, publicKey: new Uint8Array(32).fill(9), signature: new Uint8Array(64).fill(3) }
})

const provisionalCreds = () => ({
	...baseCreds(),
	me: { id: '6281234567890@s.whatsapp.net', name: 'Rig User' },
	pairingCode: 'ABCD1234',
	pairingCodeRef: new Uint8Array([1, 2, 3])
})

test('fix320-provisional-pairing-reconnect-payload (HB-1040): provisional me composes a registration payload, not login', () => {
	const payload = composeClientPayload(provisionalCreds(), {}, registrationMaterial())
	assert.equal(payload.pull, false, 'a provisional identity must not pull like a login')
	assert.equal(payload.passive, false, 'a provisional identity defaults passive off like a registration')
	assert.ok(payload.devicePairingData, 'a provisional identity carries the device pairing data')
	assert.equal(payload.devicePairingData.eIdent.length, 33, 'eIdent carries the 0x05 prefix (HB-1035 add. 20)')
	assert.equal(payload.username, undefined, 'the provisional username is not a server-acknowledged login identity')
	assert.equal(payload.device, undefined)
	assert.equal(payload.pushName, undefined, 'the provisional name must not ride out as a login pushName')
	assert.equal(payload.lidDbMigrated, undefined)

	// An explicit passive pin still wins for the field itself, but
	// the mode stays registration.
	const pinned = composeClientPayload(provisionalCreds(), { passive: true }, registrationMaterial())
	assert.equal(pinned.passive, true)
	assert.equal(pinned.pull, false)
	assert.ok(pinned.devicePairingData)
})

test('HB-1040: every provisional marker alone forces registration mode', () => {
	const markers = [
		{ pairingCode: 'ABCD1234' },
		{ pairingEphemeralKeyPair: kp() },
		{ pairingCodeRef: new Uint8Array([9]) },
		{ pairingCodeGeneratedAt: 1_700_000_000_000 }
	]
	for (const marker of markers) {
		const creds = { ...baseCreds(), me: { id: '6281234567890@s.whatsapp.net' }, ...marker }
		const payload = composeClientPayload(creds, {}, registrationMaterial())
		assert.equal(payload.pull, false, `marker ${Object.keys(marker)[0]} must force registration mode`)
		assert.ok(payload.devicePairingData, `marker ${Object.keys(marker)[0]} must carry pairing data`)
		assert.equal(payload.username, undefined)
	}
})

test('HB-1040: provisional creds without registration material fail structured instead of composing login', () => {
	assert.throws(() => composeClientPayload(provisionalCreds()), hasCode('session/bad-credentials'))
})

test('HB-1040: a throwing marker getter fails structured at the composer, never a raw host throw', () => {
	const creds = { ...baseCreds(), me: { id: '6281234567890@s.whatsapp.net' } }
	Object.defineProperty(creds, 'pairingCode', {
		get() {
			throw new Error('host boom')
		}
	})
	assert.throws(() => composeClientPayload(creds, {}, registrationMaterial()), hasCode('session/bad-credentials'))
})

test('HB-1040 control: a registered me without markers still composes a login payload', () => {
	const creds = { ...baseCreds(), me: { id: '6281234567890:5@s.whatsapp.net', name: 'Rig User' } }
	const payload = composeClientPayload(creds, {}, registrationMaterial())
	assert.equal(payload.pull, true)
	assert.equal(payload.passive, true)
	assert.equal(payload.username, 6281234567890)
	assert.equal(payload.device, 5)
	// HB-1035 addendum 14: pushName is caller-stated only; the stored
	// identity name no longer rides out as a login pushName.
	assert.equal(payload.pushName, undefined)
	assert.equal(payload.lidDbMigrated, false)
	assert.equal(payload.devicePairingData, undefined, 'registration material is ignored for a true login')

	const pinned = composeClientPayload(creds, { passive: false })
	assert.equal(pinned.passive, false, 'an explicit passive pin still wins for a login')
	assert.equal(pinned.pull, true)
})

test('HB-1040 control: unregistered creds compose a registration payload as before', () => {
	const payload = composeClientPayload(baseCreds(), {}, registrationMaterial())
	assert.equal(payload.pull, false)
	assert.equal(payload.passive, false)
	assert.ok(payload.devicePairingData)
	assert.equal(payload.username, undefined)
})

// ---- handshake trial ---------------------------------------------------------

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
		payloads: [],
		script: (node) => node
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
				this.rig.payloads.push(decodeClientPayload(finish.clientPayload))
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

test('fix320-provisional-pairing-reconnect-payload (HB-1040): in-process reconnect during a pending pairing-code handshakes with a registration payload', async () => {
	const rig = makeRig()
	const REF = Buffer.from('ref-hb1040', 'utf8')
	rig.script = (node) => {
		const link = findDescendant(node, 'link_code_companion_reg')
		if (link?.attrs?.stage === 'companion_hello') {
			return {
				tag: 'iq',
				attrs: { ...node.attrs, type: 'result' },
				content: [{ tag: 'link_code_companion_reg', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: REF }] }]
			}
		}

		return node
	}
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		pairingMode: 'code',
		pairingCodeTimeoutMs: 30_000,
		credsStore: new MemoryCredsStore(),
		reconnect: { enabled: true, backoff: { baseMs: 5, factor: 1, maxMs: 10 } }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		assert.equal(rig.payloads.length, 1)
		assert.ok(rig.payloads[0].devicePairingData, 'the first handshake is a registration payload')

		// Stage the provisional identity in-process, then drop the
		// socket: the reconnect runs in the same process, so the
		// load-time provisional cleanup never sees these creds.
		await client.requestPairingCode('6281234567890')
		const firstTransport = holder.transport
		firstTransport.drop()
		await waitFor(() => rig.payloads.length === 2, 'the reconnect handshake payload')

		const second = rig.payloads[1]
		assert.ok(second.devicePairingData, 'HB-1040: the reconnect handshake must carry pairing data, not a login')
		assert.equal(second.pull, false, 'HB-1040: the reconnect payload must not pull like a login')
		assert.equal(second.passive, false)
		assert.equal(second.username, undefined, 'HB-1040: the provisional username must not be presented as a login identity')
		assert.equal(client.session.state(), 'awaiting-code', 'the pending pairing survives the reconnect')
	} finally {
		await client.end().catch(() => {})
	}

	assert.equal(unhandled, 0, 'no orphan rejections')
})
