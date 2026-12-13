// Cryptographic primitives over node:crypto — no third-party crypto code.
//
// X25519 provides key agreement for the Noise handshake, Ed25519 provides
// the certificate signatures, AES-256-GCM the handshake/transport cipher,
// SHA-256 the handshake hash, HKDF-SHA256 the key schedule. Raw key
// material is exchanged as 32-byte buffers throughout the kernel.

import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	sign as cryptoSign,
	verify as cryptoVerify,
	type KeyObject
} from 'node:crypto'

import { SessionError } from '../errors.js'

export interface KeyPairBytes {
	publicKey: Buffer
	privateKey: Buffer
}

// HB-1004 addendum 150: byte lengths at this boundary are
// measured through the intrinsic TypedArray getter, never the
// shadowable `length` property — a 5-byte view carrying an own
// `length: 32` passed the guards below and key agreement ran
// over bytes outside the view, and a Proxy-wrapped view threw
// a raw TypeError out of the guard itself. An unmeasurable
// view measures -1 and every exact-length guard refuses it.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array).prototype as object,
	'byteLength'
)?.get as ((this: Uint8Array) => number) | undefined

const intrinsicLength = (bytes: Uint8Array): number => {
	try {
		return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength
	} catch {
		return -1
	}
}

// HB-1004 addendum 156: slicing a host view goes through
// the intrinsic TypedArray method captured here — an
// own-property `subarray` shadow on a genuine ciphertext
// view threw a raw TypeError before the try that turns
// every other decrypt failure into gcm-auth-failed.
const typedArraySubarray = Uint8Array.prototype.subarray as (
	this: Uint8Array,
	begin?: number,
	end?: number
) => Uint8Array

const intrinsicSubarray = (bytes: Uint8Array, begin: number, end?: number): Uint8Array =>
	typedArraySubarray.call(bytes, begin, end)

const jwkFromRaw = (crv: 'X25519' | 'Ed25519', pub: Buffer, priv?: Buffer) => {
	const jwk: Record<string, string> = {
		kty: 'OKP',
		crv,
		x: pub.toString('base64url')
	}
	if (priv) {
		jwk['d'] = priv.toString('base64url')
	}

	return jwk
}

const exportRawPair = (publicKey: KeyObject, privateKey: KeyObject): KeyPairBytes => {
	const pub = publicKey.export({ format: 'jwk' }) as { x?: string }
	const priv = privateKey.export({ format: 'jwk' }) as { d?: string }
	if (!pub.x || !priv.d) {
		throw new SessionError('key-export-failed', 'generated key pair could not be exported as raw bytes')
	}

	return {
		publicKey: Buffer.from(pub.x, 'base64url'),
		privateKey: Buffer.from(priv.d, 'base64url')
	}
}

export const generateX25519KeyPair = (): KeyPairBytes => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return exportRawPair(publicKey, privateKey)
}

export const generateEd25519KeyPair = (): KeyPairBytes => {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519')
	return exportRawPair(publicKey, privateKey)
}

const privateKeyObject = (crv: 'X25519' | 'Ed25519', pair: KeyPairBytes): KeyObject => {
	return createPrivateKey({ key: jwkFromRaw(crv, pair.publicKey, pair.privateKey), format: 'jwk' })
}

const publicKeyObject = (crv: 'X25519' | 'Ed25519', pub: Buffer): KeyObject => {
	return createPublicKey({ key: jwkFromRaw(crv, pub), format: 'jwk' })
}

/** X25519 Diffie-Hellman: 32-byte shared secret. */
export const x25519SharedSecret = (own: KeyPairBytes, peerPublic: Uint8Array): Buffer => {
	const peerLength = intrinsicLength(peerPublic)
	if (peerLength !== 32) {
		throw new SessionError('bad-peer-key', `X25519 peer key must be 32 bytes, got ${peerLength}`)
	}

	try {
		return diffieHellman({
			privateKey: privateKeyObject('X25519', own),
			publicKey: publicKeyObject('X25519', Buffer.from(peerPublic))
		})
	} catch {
		// node:crypto rejects low-order/invalid peer points with raw OpenSSL
		// errors; a hostile peer key is a session failure, not a crash.
		throw new SessionError('dh-failed', 'X25519 key agreement failed — the peer public key is not a valid curve point')
	}
}

export const ed25519Sign = (pair: KeyPairBytes, data: Uint8Array): Buffer => {
	try {
		return cryptoSign(null, data, privateKeyObject('Ed25519', pair))
	} catch {
		throw new SessionError('sign-failed', 'Ed25519 signing failed — the signing key pair is malformed')
	}
}

export const ed25519Verify = (pub: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean => {
	if (intrinsicLength(pub) !== 32 || intrinsicLength(signature) !== 64) {
		return false
	}

	try {
		return cryptoVerify(null, data, publicKeyObject('Ed25519', Buffer.from(pub)), Buffer.from(signature))
	} catch {
		return false
	}
}

const GCM_TAG_LENGTH = 16

const requireCipherParams = (key: Uint8Array, iv: Uint8Array): void => {
	const keyLength = intrinsicLength(key)
	if (keyLength !== 32) {
		throw new SessionError('bad-cipher-key', `AES-256-GCM key must be 32 bytes, got ${keyLength}`)
	}

	const ivLength = intrinsicLength(iv)
	if (ivLength !== 12) {
		throw new SessionError('bad-cipher-iv', `AES-GCM IV must be 12 bytes, got ${ivLength}`)
	}
}

/** AES-256-GCM encrypt; output is ciphertext with the 16-byte tag appended. */
export const aesGcmEncrypt = (key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Buffer => {
	requireCipherParams(key, iv)
	try {
		const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH })
		if (aad && aad.length > 0) {
			cipher.setAAD(Buffer.from(aad))
		}

		const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
		return Buffer.concat([body, cipher.getAuthTag()])
	} catch (err) {
		if (err instanceof SessionError) {
			throw err
		}

		throw new SessionError('gcm-encrypt-failed', 'AES-GCM encryption failed')
	}
}

/** AES-256-GCM decrypt of ciphertext with appended tag. Throws SessionError on authentication failure. */
export const aesGcmDecrypt = (key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array, aad?: Uint8Array): Buffer => {
	requireCipherParams(key, iv)
	const ciphertextLength = intrinsicLength(ciphertext)
	if (ciphertextLength < GCM_TAG_LENGTH) {
		throw new SessionError('gcm-too-short', 'AES-GCM ciphertext is shorter than its authentication tag')
	}

	const body = intrinsicSubarray(ciphertext, 0, ciphertextLength - GCM_TAG_LENGTH)
	const tag = intrinsicSubarray(ciphertext, ciphertextLength - GCM_TAG_LENGTH)
	try {
		const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LENGTH })
		decipher.setAuthTag(Buffer.from(tag))
		if (aad && aad.length > 0) {
			decipher.setAAD(Buffer.from(aad))
		}

		return Buffer.concat([decipher.update(body), decipher.final()])
	} catch {
		throw new SessionError('gcm-auth-failed', 'AES-GCM authentication failed — ciphertext, key, or associated data mismatch')
	}
}

export const sha256 = (data: Uint8Array): Buffer => {
	// HB-1004 addendum 150: a Proxy-wrapped view reached
	// node:crypto unguarded and surfaced its raw
	// ERR_INVALID_ARG_TYPE — unusable input is a session
	// failure here, like every other primitive in this file.
	try {
		return createHash('sha256').update(data).digest()
	} catch {
		throw new SessionError('sha256-failed', 'SHA-256 hashing failed — the input is not a usable byte view')
	}
}

/** HKDF-SHA256 with the given salt and info; returns `length` bytes. */
export const hkdfSha256 = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length = 64): Buffer => {
	// RFC 5869 caps the output at 255 hash outputs; node:crypto enforces the
	// same bound with a raw error, so the range is checked here first.
	if (!Number.isInteger(length) || length < 1 || length > 255 * 32) {
		throw new SessionError('bad-hkdf-length', `HKDF output length must be an integer in [1, ${255 * 32}], got ${String(length)}`)
	}

	try {
		return Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
	} catch {
		throw new SessionError('hkdf-failed', 'HKDF-SHA256 derivation failed — key material, salt, or info is unusable')
	}
}

/** The 12-byte GCM IV for a frame counter: zero-filled, counter big-endian in the last 4 bytes. */
export const counterIv = (counter: number): Buffer => {
	// The counter occupies exactly 4 IV bytes; anything outside the unsigned
	// 32-bit range would silently wrap into another frame's nonce, so it is
	// rejected instead of coerced.
	if (!Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) {
		throw new SessionError('bad-counter', `frame counter must be an integer in [0, 4294967295], got ${String(counter)}`)
	}

	const iv = Buffer.alloc(12)
	iv.writeUInt32BE(counter, 8)
	return iv
}

// ---- XEdDSA (HB-1020) -------------------------------------------------------
//
// The server certificate chain is signed with XEdDSA over Curve25519
// keys, not plain Ed25519: the pinned root and the intermediate key
// are Montgomery u-coordinates and each signature carries the sign
// bit of the Edwards public key in its top bit. Verifying them as
// Ed25519 rejected every live chain. Verification converts the
// u-coordinate to the Edwards y-coordinate and delegates the
// equation to node:crypto; signing (needed by the offline rig, which
// must issue chains the real verifier accepts) runs the Edwards
// scalar multiplication directly.

const ED_P = 2n ** 255n - 19n
const ED_L = 2n ** 252n + 27742317777372353535851937790883648493n
const ED_D = (-121665n * modInv(121666n, ED_P)) % ED_P

function modInv(value: bigint, modulus: bigint): bigint {
	let result = 1n
	let base = ((value % modulus) + modulus) % modulus
	let exponent = modulus - 2n
	while (exponent > 0n) {
		if (exponent & 1n) {
			result = (result * base) % modulus
		}

		base = (base * base) % modulus
		exponent >>= 1n
	}

	return result
}

const modP = (value: bigint): bigint => ((value % ED_P) + ED_P) % ED_P

const bytesToBigIntLE = (bytes: Uint8Array): bigint => {
	let value = 0n
	for (let index = bytes.length - 1; index >= 0; index -= 1) {
		value = (value << 8n) | BigInt(bytes[index]!)
	}

	return value
}

const bigIntToBytesLE = (value: bigint, length: number): Buffer => {
	const out = Buffer.alloc(length)
	let remaining = value
	for (let index = 0; index < length; index += 1) {
		out[index] = Number(remaining & 0xffn)
		remaining >>= 8n
	}

	return out
}

interface EdwardsPoint {
	x: bigint
	y: bigint
	z: bigint
	t: bigint
}

const edwardsBase = (): EdwardsPoint => {
	const y = modP(4n * modInv(5n, ED_P))
	const xSquared = modP((y * y - 1n) * modInv(modP(ED_D * y * y + 1n), ED_P))
	let x = modPow(xSquared, (ED_P + 3n) / 8n)
	if (modP(x * x - xSquared) !== 0n) {
		x = modP(x * modPow(2n, (ED_P - 1n) / 4n))
	}

	if (x & 1n) {
		x = ED_P - x
	}

	return { x, y, z: 1n, t: modP(x * y) }
}

function modPow(base: bigint, exponent: bigint): bigint {
	let result = 1n
	let factor = modP(base)
	let remaining = exponent
	while (remaining > 0n) {
		if (remaining & 1n) {
			result = modP(result * factor)
		}

		factor = modP(factor * factor)
		remaining >>= 1n
	}

	return result
}

const edwardsAdd = (first: EdwardsPoint, second: EdwardsPoint): EdwardsPoint => {
	const a = modP((first.y - first.x) * (second.y - second.x))
	const b = modP((first.y + first.x) * (second.y + second.x))
	const c = modP(2n * ED_D * first.t * second.t)
	const d = modP(2n * first.z * second.z)
	const e = modP(b - a)
	const f = modP(d - c)
	const g = modP(d + c)
	const h = modP(b + a)
	return { x: modP(e * f), y: modP(g * h), t: modP(e * h), z: modP(f * g) }
}

const edwardsDouble = (point: EdwardsPoint): EdwardsPoint => {
	const a = modP(point.x * point.x)
	const b = modP(point.y * point.y)
	const c = modP(2n * point.z * point.z)
	const d = modP(-a)
	const e = modP((point.x + point.y) * (point.x + point.y) - a - b)
	const g = modP(d + b)
	const f = modP(g - c)
	const h = modP(d - b)
	return { x: modP(e * f), y: modP(g * h), t: modP(e * h), z: modP(f * g) }
}

const edwardsScalarMult = (scalar: bigint, point: EdwardsPoint): EdwardsPoint => {
	let result: EdwardsPoint = { x: 0n, y: 1n, z: 1n, t: 0n }
	let addend = point
	let remaining = scalar
	while (remaining > 0n) {
		if (remaining & 1n) {
			result = edwardsAdd(result, addend)
		}

		addend = edwardsDouble(addend)
		remaining >>= 1n
	}

	return result
}

const encodeEdwardsPoint = (point: EdwardsPoint): Buffer => {
	const zInv = modInv(point.z, ED_P)
	const x = modP(point.x * zInv)
	const y = modP(point.y * zInv)
	const out = bigIntToBytesLE(y, 32)
	if (x & 1n) {
		out[31] = out[31]! | 0x80
	}

	return out
}

const sha512 = (data: Uint8Array): Buffer => createHash('sha512').update(data).digest()

/**
 * Verify an XEdDSA signature: `publicKey` is the 32-byte Curve25519
 * (Montgomery) public key, `signature` the 64-byte signature whose
 * top bit carries the Edwards sign bit.
 */
export const xeddsaVerify = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean => {
	if (intrinsicLength(publicKey) !== 32 || intrinsicLength(signature) !== 64) {
		return false
	}

	const u = bytesToBigIntLE(publicKey) & ((1n << 255n) - 1n)
	if (u === ED_P - 1n) {
		return false
	}

	const y = modP((u - 1n) * modInv(u + 1n, ED_P))
	const edwardsPublic = bigIntToBytesLE(y, 32)
	const signBit = signature[63]! & 0x80
	edwardsPublic[31] = (edwardsPublic[31]! & 0x7f) | signBit
	const edwardsSignature = Buffer.from(signature)
	edwardsSignature[63] = edwardsSignature[63]! & 0x7f
	return ed25519Verify(edwardsPublic, message, edwardsSignature)
}

/** Produce an XEdDSA signature with an X25519 key pair (offline rig / tests). */
export const xeddsaSign = (pair: KeyPairBytes, message: Uint8Array): Buffer => {
	const clamped = Buffer.from(pair.privateKey)
	clamped[0] = clamped[0]! & 248
	clamped[31] = (clamped[31]! & 127) | 64
	const scalar = bytesToBigIntLE(clamped)
	const publicPoint = edwardsScalarMult(scalar, edwardsBase())
	const publicEncoded = encodeEdwardsPoint(publicPoint)
	const noncePrefix = Buffer.alloc(32, 0xff)
	noncePrefix[0] = 0xfe
	const nonceHash = sha512(Buffer.concat([noncePrefix, clamped, Buffer.from(message)]))
	const nonce = bytesToBigIntLE(nonceHash) % ED_L
	const nonceEncoded = encodeEdwardsPoint(edwardsScalarMult(nonce, edwardsBase()))
	const challenge = bytesToBigIntLE(sha512(Buffer.concat([nonceEncoded, publicEncoded, Buffer.from(message)]))) % ED_L
	const s = (nonce + challenge * scalar) % ED_L
	const signature = Buffer.concat([nonceEncoded, bigIntToBytesLE(s, 32)])
	if (publicEncoded[31]! & 0x80) {
		signature[63] = signature[63]! | 0x80
	}

	return signature
}
