// Fix batch 3.0.3 — head items: HB-715 (ClientPayload wire schema),
// HB-716 (routed noise prologue), the version auto-catch order, and
// HB-513 addendum (protobuf writer type gates).
//
// The HB-715 golden vectors below were produced by encoding the
// reference-semantics payload objects with the pinned wire schema
// itself (the schema implementation in the 2.x tree) — the v3 composer
// + encoder must reproduce them byte for byte. The field walker in
// this file is schema-independent on purpose: it reads raw field
// numbers off the wire, so a regression to the Fase 0 layout (which
// decoded to an EMPTY payload under the real schema) fails here even
// though the tree's own decoder would happily round-trip it.

import assert from 'node:assert/strict'
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import test from 'node:test'

import {
	BUNDLED_WA_VERSION,
	composeClientPayload,
	createClient,
	createConnectVersionResolver,
	fetchLatestBaileysVersion,
	fetchLatestWaVersion,
	fetchLatestWaWebVersion
} from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	ProtoWriter,
	STREAM_HEADER,
	buildStreamIntro,
	xeddsaSign,
	encodeCertificateDetails,
	encodeClientPayload,
	frameMessage,
	generateX25519KeyPair,
} from '../dist/esm/kernel/session/index.js'

// ---- schema-independent wire walker ---------------------------------------

const walkFields = (bytes) => {
	const fields = new Map()
	let offset = 0
	const readVarint = () => {
		let value = 0n
		let shift = 0n
		for (;;) {
			const byte = bytes[offset]
			offset += 1
			value |= BigInt(byte & 0x7f) << shift
			if ((byte & 0x80) === 0) {
				return value
			}

			shift += 7n
		}
	}
	while (offset < bytes.length) {
		const tag = readVarint()
		const field = Number(tag >> 3n)
		const wire = Number(tag & 7n)
		let value
		if (wire === 0) {
			value = readVarint()
		} else if (wire === 2) {
			const length = Number(readVarint())
			value = bytes.subarray(offset, offset + length)
			offset += length
		} else if (wire === 5) {
			value = bytes.subarray(offset, offset + 4)
			offset += 4
		} else if (wire === 1) {
			value = bytes.subarray(offset, offset + 8)
			offset += 8
		} else {
			throw new Error(`unsupported wire type ${wire}`)
		}

		if (!fields.has(field)) {
			fields.set(field, [])
		}

		fields.get(field).push({ wire, value })
	}

	return fields
}

const firstVarint = (fields, field) => {
	const entry = fields.get(field)?.[0]
	assert.ok(entry, `field ${field} must be present`)
	assert.equal(entry.wire, 0, `field ${field} must be a varint`)
	return Number(entry.value)
}

const firstBytes = (fields, field) => {
	const entry = fields.get(field)?.[0]
	assert.ok(entry, `field ${field} must be present`)
	assert.equal(entry.wire, 2, `field ${field} must be length-delimited`)
	return entry.value
}

// ---- shared fixtures -------------------------------------------------------

// HB-795 add. 43 (3.0.22): creds fixtures carry genuine X25519
// pairs. The golden vectors below pin exact bytes, so the pair
// is derived deterministically: the fill byte seeds the private
// key and the public key is the one that seed derives.
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const pair = (fill) => {
	const privateKey = Buffer.alloc(32, fill)
	const der = Buffer.concat([X25519_PKCS8_PREFIX, privateKey])
	const publicKey = Buffer.from(
		createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ type: 'spki', format: 'der' }).subarray(-32)
	)
	return { publicKey, privateKey }
}
const baseCreds = () => ({ identityKey: pair(0x11), noiseKey: pair(0x44), registrationId: 4242 })
const loginCreds = () => ({ ...baseCreds(), me: { id: '6281234567890:19@s.whatsapp.net', name: 'Tester' } })
const registrationMaterial = () => ({
	signedPreKey: { keyId: 987654, publicKey: Buffer.alloc(32, 0x22), signature: Buffer.alloc(64, 0x33) }
})

// Golden bytes: the reference-semantics login payload (registered
// identity 6281234567890 device 19, default wire options, bundled
// version) encoded with the pinned wire schema. HB-1035 addendum 14:
// the aligned defaults carry webSubPlatform WIN_HYBRID (3) and no
// pushName (the stored name 'Tester' is not a payload source).
// HB-1035 addendum 53 (batch 3.0.31): the locale country defaults
// to 'US' (donor configuration default), so userAgent field 12
// rides 'US' and the userAgent block grows by 4 bytes.
const GOLDEN_LOGIN_HEX =
	'08d2a585b6e7b60118012a36080e120b080210b81718d5e1edf7031a0330303022033030302a03302e313a074465736b746f704203302e3150005a02656e620255533202200060016801900113880201c80200'
// Golden bytes: the reference-semantics registration payload
// (registrationId 4242, identity key derived from the 0x11*32
// private seed — HB-795 add. 43 genuine pair, eIdent
// 7b4e909b…73f13 — signed pre-key id 987654
// with key 0x22*32 and signature 0x33*64, bundled version) encoded
// with the pinned wire schema. HB-1035 addendum 14: deviceProps
// requireFullSync is true under the full-sync default.
const GOLDEN_REGISTRATION_HEX =
	'18002a36080e120b080210b81718d5e1edf7031a0330303022033030302a03302e313a074465736b746f704203302e3150005a02656e6202555332022000600168019a01d7010a04000010921201051a21057b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f1322030f12062a210522222222222222222222222222222222222222222222222222222222222222223240333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333333a10ddce00a3d808c624249c27e7c16dc1dc422d0a064368726f6d651206080a100f1807180120012a171880502001300038014001480150015801600170017800880200'

// ---- HB-715 ----------------------------------------------------------------

test('HB-715: the login payload is byte-identical to the pinned wire schema encoding', () => {
	const bytes = encodeClientPayload(composeClientPayload(loginCreds()))
	assert.equal(Buffer.from(bytes).toString('hex'), GOLDEN_LOGIN_HEX)
})

test('HB-715: the registration payload is byte-identical to the pinned wire schema encoding', () => {
	const bytes = encodeClientPayload(composeClientPayload(baseCreds(), {}, registrationMaterial()))
	assert.equal(Buffer.from(bytes).toString('hex'), GOLDEN_REGISTRATION_HEX)
})

test('HB-715: the login payload carries the full field map under the real layout', () => {
	const fields = walkFields(Buffer.from(encodeClientPayload(composeClientPayload(loginCreds()))))
	// The Fase 0 layout wrote passive at field 2 and webInfo at field 5:
	// under the real schema those decode as nothing the server reads.
	assert.equal(fields.has(2), false, 'field 2 must not be used')
	assert.equal(firstVarint(fields, 1), 6281234567890)
	assert.equal(firstVarint(fields, 3), 1, 'passive = 3, true for login')
	const ua = walkFields(firstBytes(fields, 5))
	assert.equal(firstVarint(ua, 1), 14, 'userAgent.platform = WEB')
	const av = walkFields(firstBytes(ua, 2))
	assert.deepEqual([firstVarint(av, 1), firstVarint(av, 2), firstVarint(av, 3)], [...BUNDLED_WA_VERSION])
	assert.equal(Buffer.from(firstBytes(ua, 3)).toString(), '000')
	assert.equal(Buffer.from(firstBytes(ua, 11)).toString(), 'en')
	// HB-1035 addendum 53: the locale country defaults to 'US'.
	assert.equal(Buffer.from(firstBytes(ua, 12)).toString(), 'US', 'locale country defaults to US')
	assert.equal(firstVarint(ua, 10), 0, 'releaseChannel present')
	const web = walkFields(firstBytes(fields, 6))
	assert.equal(firstVarint(web, 4), 0, 'webInfo.webSubPlatform = WEB_BROWSER by default (HB-1035 addendum 21)')
	// HB-1035 addendum 14: pushName is caller-stated only; the stored
	// name 'Tester' does not ride out.
	assert.equal(fields.has(7), false, 'no pushName by default')
	assert.equal(firstVarint(fields, 12), 1, 'connectType = WIFI_UNKNOWN')
	assert.equal(firstVarint(fields, 13), 1, 'connectReason = USER_ACTIVATED')
	assert.equal(firstVarint(fields, 18), 19, 'device from the identity id')
	assert.equal(firstVarint(fields, 33), 1, 'pull = true for login')
	assert.equal(firstVarint(fields, 41), 0, 'lidDbMigrated = false, present on the wire')
	assert.equal(fields.has(19), false, 'a login payload carries no pairing data')
})

test('HB-715: the registration payload carries the full device pairing data', () => {
	const fields = walkFields(Buffer.from(encodeClientPayload(composeClientPayload(baseCreds(), {}, registrationMaterial()))))
	assert.equal(firstVarint(fields, 3), 0, 'passive = false for registration')
	assert.equal(firstVarint(fields, 33), 0, 'pull = false for registration')
	const reg = walkFields(firstBytes(fields, 19))
	assert.deepEqual([...firstBytes(reg, 1)], [0, 0, 0x10, 0x92], 'eRegid = registrationId big-endian 4')
	assert.deepEqual([...firstBytes(reg, 2)], [5], 'eKeytype = the 0x05 key type byte')
	// HB-1035 add. 20: eIdent/eSkeyVal ride in the 33-byte
	// 0x05-prefixed form the server validates.
	assert.equal(firstBytes(reg, 3).length, 33, 'eIdent = identity public key, 0x05-prefixed')
	assert.equal(firstBytes(reg, 3)[0], 5, 'eIdent carries the key-type prefix')
	assert.deepEqual([...firstBytes(reg, 4)], [0x0f, 0x12, 0x06], 'eSkeyId = signed pre-key id big-endian 3')
	assert.equal(firstBytes(reg, 5).length, 33, 'eSkeyVal = signed pre-key public key, 0x05-prefixed')
	assert.equal(firstBytes(reg, 6).length, 64, 'eSkeySig = signed pre-key signature')
	const expectedHash = createHash('md5').update('2.3000.1056665813').digest()
	assert.deepEqual(Buffer.from(firstBytes(reg, 7)), expectedHash, 'buildHash = md5 of the version string')
	const props = walkFields(firstBytes(reg, 8))
	assert.equal(Buffer.from(firstBytes(props, 1)).toString(), 'Chrome', 'deviceProps.os')
	const propsVersion = walkFields(firstBytes(props, 2))
	assert.deepEqual([firstVarint(propsVersion, 1), firstVarint(propsVersion, 2), firstVarint(propsVersion, 3)], [10, 15, 7])
	assert.equal(firstVarint(props, 3), 1, 'deviceProps.platformType = CHROME')
	assert.equal(firstVarint(props, 4), 1, 'deviceProps.requireFullSync = true under the full-sync default (HB-1035 addendum 14)')
	const history = walkFields(firstBytes(props, 5))
	assert.equal(firstVarint(history, 3), 10240, 'historySyncConfig.storageQuotaMb')
})

test('HB-715: composing a registration payload without the signed pre-key material fails loudly', () => {
	assert.throws(
		() => composeClientPayload(baseCreds()),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-credentials'
	)
	assert.throws(
		() => composeClientPayload(baseCreds(), {}, { signedPreKey: { keyId: 1, publicKey: new Uint8Array(0), signature: Buffer.alloc(64) } }),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-credentials'
	)
})

// ---- HB-513 addendum ---------------------------------------------------------

test('HB-513 add.1: the protobuf writer rejects wrong-typed values with the structured error', () => {
	const isBadValue = (err) => err.name === 'SessionError' && err.code === 'session/bad-protobuf-value'
	assert.throws(() => new ProtoWriter().varint('abc'), isBadValue)
	assert.throws(() => new ProtoWriter().varint('12'), isBadValue, 'a numeric string must not be silently accepted')
	assert.throws(() => new ProtoWriter().varint(null), isBadValue)
	assert.throws(() => new ProtoWriter().bytesField(1, 'ABC'), isBadValue, 'a string must not encode as NUL bytes')
	assert.throws(() => new ProtoWriter().bytesField(1, null), isBadValue)
	assert.throws(() => new ProtoWriter().stringField(1, 42), isBadValue)
	// Sanity: well-typed values still encode.
	assert.ok(new ProtoWriter().varintField(1, 300).stringField(2, 'ok').bytesField(3, new Uint8Array([1])).finish().length > 0)
})

// ---- version auto-catch ------------------------------------------------------

test('auto-catch: fetchLatestWaVersion reads client_revision from the service worker first (authority)', async () => {
	// The sw.js body reports a NEWER revision than the pinned Defaults
	// line would: the sw.js value must win — the pin lags behind what
	// the server actually requires (1 Dec 2026: pin 1043857760 vs
	// live 1056665813, proved by the Tenka V2 pairing).
	const latest = await fetchLatestWaVersion({
		fetchImpl: async (url) =>
			url.includes('sw.js')
				? { ok: true, status: 200, text: async () => '...\\"client_revision\\":1056665813,...' }
				: { ok: true, status: 200, text: async () => 'const version = [2, 3000, 1043857760]\n' }
	})
	assert.deepEqual(latest, { version: [2, 3000, 1056665813], isLatest: true })
})

test('auto-catch validation: a stale pin labeled latest cannot beat the live sw.js revision (Hermes defect)', async () => {
	// The exact Hermes failure: the master pin source answers its stale
	// value and calls it latest. Cross-validation must fall FORWARD to
	// the live client_revision — this test fails if any path trusts a
	// source's isLatest label or the pin alone.
	const fetchImpl = async (url) =>
		url.includes('sw.js')
			? { ok: true, status: 200, text: async () => 'x"client_revision":1056665813,y' }
			: { ok: true, status: 200, text: async () => 'const version = [2, 3000, 1043857760]\n' }
	const latest = await fetchLatestWaVersion({ fetchImpl })
	assert.deepEqual(latest.version, [2, 3000, 1056665813])
	assert.equal(latest.isLatest, true)
	// The same through the connect resolver (the port the client uses):
	const resolver = createConnectVersionResolver({
		fetchLatest: async () => (await fetchLatestWaVersion({ fetchImpl })).version
	})
	assert.deepEqual(await resolver.resolve(), [2, 3000, 1056665813])
	// And the maximum rule is symmetric: a fresher pin beats an older
	// sw.js read — the authority is the maximum, not the source order.
	const pinFresher = await fetchLatestWaVersion({
		fetchImpl: async (url) =>
			url.includes('sw.js')
				? { ok: true, status: 200, text: async () => 'x"client_revision":1056665813,y' }
				: { ok: true, status: 200, text: async () => 'const version = [2, 3000, 1060000000]\n' }
	})
	assert.deepEqual(pinFresher.version, [2, 3000, 1060000000])
})

test('auto-catch: fetchLatestWaVersion falls back to the pinned version line when the service worker cannot be read', async () => {
	const latest = await fetchLatestWaVersion({
		fetchImpl: async (url) =>
			url.includes('sw.js')
				? { ok: false, status: 403, text: async () => '' }
				: { ok: true, status: 200, text: async () => '// header\nconst version = [2, 3000, 1059000004]\n// footer\n' }
	})
	assert.deepEqual(latest, { version: [2, 3000, 1059000004], isLatest: true })
})

test('auto-catch: fetchLatestWaWebVersion parses client_revision in both quote forms', async () => {
	// HB-1012 add. 7 (batch 3.0.23): candidates at or below the
	// baked floor are gated out, so fixtures sit above it.
	const plain = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'x"client_revision":1059000001,y' })
	})
	assert.deepEqual(plain, { version: [2, 3000, 1059000001], isLatest: true })
	const escaped = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'x\\"client_revision\\":1059000002,y' })
	})
	assert.deepEqual(escaped, { version: [2, 3000, 1059000002], isLatest: true })
	assert.deepEqual(
		await fetchLatestBaileysVersion({
			fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'const version = [2, 3000, 1059000003]\n' })
		}),
		{ version: [2, 3000, 1059000003], isLatest: true }
	)
})

test('auto-catch: fetchLatestWaVersion falls back to the bundled floor on any failure', async () => {
	const floor = { version: [...BUNDLED_WA_VERSION], isLatest: false }
	assert.deepEqual(
		await fetchLatestWaVersion({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) }),
		floor
	)
	assert.deepEqual(
		await fetchLatestWaVersion({
			fetchImpl: async () => {
				throw new Error('network down')
			}
		}),
		floor
	)
	assert.deepEqual(
		await fetchLatestWaVersion({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'no version here' }) }),
		floor
	)
	// The floor itself is the known-good Dec 1 version, never the stale pin.
	assert.deepEqual(floor.version, [2, 3000, 1056665813])
})

test('auto-catch: the connect resolver takes the fetched version when it is newer', async () => {
	const resolver = createConnectVersionResolver({ fetchLatest: async () => [2, 3000, 1056665814] })
	assert.deepEqual(await resolver.resolve(), [2, 3000, 1056665814])
})

test('auto-catch: a failed fetch resolves to the remembered version, never a downgrade', async () => {
	// HB-872 add. 1 (batch 3.0.24): the remembered version must sit above
	// the bundled floor for the no-downgrade verdict to be observable.
	let memory = JSON.stringify({ version: [2, 3000, 1057000000] })
	const storage = {
		read: async () => memory,
		write: async (text) => {
			memory = text
		}
	}
	const failing = createConnectVersionResolver({
		storage,
		fetchLatest: async () => {
			throw new Error('offline')
		}
	})
	assert.deepEqual(await failing.resolve(), [2, 3000, 1057000000])
	const olderFetch = createConnectVersionResolver({ storage, fetchLatest: async () => [2, 3000, 1043857760] })
	assert.deepEqual(await olderFetch.resolve(), [2, 3000, 1057000000], 'a stale fetch must not downgrade the remembered version')
})

test('auto-catch: a failed fetch with no memory resolves to the bundled floor instead of throwing', async () => {
	const resolver = createConnectVersionResolver({
		fetchLatest: async () => {
			throw new Error('offline')
		}
	})
	assert.deepEqual(await resolver.resolve(), [...BUNDLED_WA_VERSION])
})

// ---- client-level rig: HB-716 + HB-715 + auto-catch through createClient -----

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

class RoutedRigTransport {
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

	get handlerCount() {
		return this.dataHandlers.size + this.closeHandlers.size + this.errorHandlers.size
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`rig transport cannot send while ${this._state}`)
		}

		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			// The wire framing carries the full routed intro (ED prefix +
			// routing info + stream header); the responder below only
			// ever authenticates the bare stream header.
			const expectedIntro = buildStreamIntro(this.rig.routingInfo)
			assert.ok(
				expectedIntro.every((b, i) => chunk[i] === b),
				'the first flight must be framed with the routed stream intro'
			)
			chunk = chunk.subarray(expectedIntro.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish = this.responder.acceptClientFinish(frame)
				this.rig.capturedPayload = Buffer.from(finish.clientPayload)
				this.cipher = this.responder.transport()
				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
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

const makeRoutedRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		routingInfo: Buffer.from([0x0a, 0x0b, 0x0c, 0x0d, 0x0e]),
		capturedPayload: undefined,
		script: (node) => node
	}
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6281234567890:19@s.whatsapp.net', name: 'Tester' }
	}
}

const connectRigClient = async (rig, extra) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		routingInfo: rig.routingInfo,
		transportFactory: () => {
			holder.transport = new RoutedRigTransport(rig)
			return holder.transport
		},
		...extra
	})
	await client.connect()
	return client
}

test('HB-716: a routed handshake completes and the server receives the full login payload (HB-715)', async () => {
	const rig = makeRoutedRig()
	const client = await connectRigClient(rig, {
		initialCreds: registeredRaw(),
		// Offline rig: the version fetch is stubbed to fail, so the
		// payload must carry the bundled floor version.
		fetchLatestVersion: async () => {
			throw new Error('offline rig')
		}
	})
	try {
		assert.ok(rig.capturedPayload, 'the responder must receive the client payload')
		const fields = walkFields(rig.capturedPayload)
		assert.equal(firstVarint(fields, 1), 6281234567890)
		assert.equal(firstVarint(fields, 3), 1)
		assert.equal(firstVarint(fields, 18), 19)
		assert.equal(firstVarint(fields, 33), 1)
		assert.equal(firstVarint(fields, 41), 0)
		const ua = walkFields(firstBytes(fields, 5))
		const av = walkFields(firstBytes(ua, 2))
		assert.deepEqual(
			[firstVarint(av, 1), firstVarint(av, 2), firstVarint(av, 3)],
			[...BUNDLED_WA_VERSION],
			'with the fetch port failing the payload carries the bundled floor version'
		)
	} finally {
		await client.end()
	}
})

test('auto-catch: the client sends the fetched version when the fetch port answers newer', async () => {
	const rig = makeRoutedRig()
	const client = await connectRigClient(rig, {
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1060000000]
	})
	try {
		const fields = walkFields(rig.capturedPayload)
		const ua = walkFields(firstBytes(fields, 5))
		const av = walkFields(firstBytes(ua, 2))
		assert.deepEqual([firstVarint(av, 1), firstVarint(av, 2), firstVarint(av, 3)], [2, 3000, 1060000000])
	} finally {
		await client.end()
	}
})

test('auto-catch: a failing fetch port still connects with the bundled floor version', async () => {
	const rig = makeRoutedRig()
	const client = await connectRigClient(rig, {
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => {
			throw new Error('offline')
		}
	})
	try {
		const fields = walkFields(rig.capturedPayload)
		const ua = walkFields(firstBytes(fields, 5))
		const av = walkFields(firstBytes(ua, 2))
		assert.deepEqual([firstVarint(av, 1), firstVarint(av, 2), firstVarint(av, 3)], [...BUNDLED_WA_VERSION])
	} finally {
		await client.end()
	}
})

test('auto-catch: an explicit host pin wins over the fetched version', async () => {
	const rig = makeRoutedRig()
	const client = await connectRigClient(rig, {
		initialCreds: registeredRaw(),
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1050000000 } },
		fetchLatestVersion: async () => [2, 3000, 1060000000]
	})
	try {
		const fields = walkFields(rig.capturedPayload)
		const ua = walkFields(firstBytes(fields, 5))
		const av = walkFields(firstBytes(ua, 2))
		assert.deepEqual([firstVarint(av, 1), firstVarint(av, 2), firstVarint(av, 3)], [2, 3000, 1050000000])
	} finally {
		await client.end()
	}
})

test('HB-715: an unregistered client sends a registration payload with device pairing data', async () => {
	const rig = makeRoutedRig()
	const raw = registeredRaw()
	delete raw.me
	const client = await connectRigClient(rig, {
		initialCreds: raw,
		fetchLatestVersion: async () => {
			throw new Error('offline rig')
		}
	})
	try {
		assert.ok(rig.capturedPayload, 'the responder must receive the client payload')
		const fields = walkFields(rig.capturedPayload)
		assert.equal(firstVarint(fields, 3), 0, 'passive = false for registration')
		assert.equal(firstVarint(fields, 33), 0, 'pull = false for registration')
		const reg = walkFields(firstBytes(fields, 19))
		assert.equal(firstBytes(reg, 1).length, 4, 'eRegid is 4 bytes')
		assert.deepEqual([...firstBytes(reg, 2)], [5], 'eKeytype is the 0x05 byte')
		assert.equal(firstBytes(reg, 3).length, 33, 'eIdent is the identity public key, 0x05-prefixed (HB-1035 add. 20)')
		assert.equal(firstBytes(reg, 7).length, 16, 'buildHash is an md5 digest')
		const props = walkFields(firstBytes(reg, 8))
		assert.equal(Buffer.from(firstBytes(props, 1)).toString(), 'Chrome')
	} finally {
		await client.end()
	}
})
