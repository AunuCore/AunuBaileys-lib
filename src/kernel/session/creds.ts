// Credentials: schema, the single key-material normalization point, and
// the store contract. Written from spec/pairing-state-machine.md (Bagian B).
//
// Invariant: raw key material is normalized exactly once, here, when
// credentials enter the process. Every other layer receives validated
// 32-byte Buffers and never re-interprets encodings — the 2.x failure
// class where a base64 string flowed into a key schedule as UTF-8 bytes
// is designed out by this boundary.

import { SessionError } from '../errors.js'
import type { KeyPairBytes } from './crypto.js'

/** Key material as a host may supply it: raw bytes, or a base64 string. */
export type KeyMaterialInput = Uint8Array | string

export interface RawKeyPair {
	public: KeyMaterialInput
	private: KeyMaterialInput
}

export interface RawCredentials {
	identityKey: RawKeyPair
	noiseKey: RawKeyPair
	registrationId: number
	me?: { id: string; name?: string }
	advSecretKey?: KeyMaterialInput
	/** Opaque server-issued account details blob, kept byte-exact. */
	accountDetails?: Uint8Array
	/** Provisional pairing-code state (spec/catalog-fragments/p2-pairing.md): present only while a pairing-code request is pending, and always rolled back from a snapshot when that request ends without registration. */
	pairingCode?: string
	pairingEphemeralKeyPair?: RawKeyPair
	pairingCodeRef?: Uint8Array
	pairingCodeGeneratedAt?: number
}

export interface Credentials {
	identityKey: KeyPairBytes
	noiseKey: KeyPairBytes
	registrationId: number
	me?: { id: string; name?: string }
	advSecretKey?: Buffer
	accountDetails?: Uint8Array
	/** Provisional pairing-code state; see RawCredentials. Never present on registered credentials. */
	pairingCode?: string
	pairingEphemeralKeyPair?: KeyPairBytes
	pairingCodeRef?: Buffer
	pairingCodeGeneratedAt?: number
}

const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/

/** Upper bound for the opaque account-details blob; anything larger is corrupt or hostile input, not a credential. */
const MAX_ACCOUNT_DETAILS_BYTES = 1024 * 1024

/**
 * Normalize one piece of key material to a Buffer of exactly
 * `expectedLength` bytes. Accepts Buffer/Uint8Array or a base64 string;
 * anything else — or a wrong length after decoding — is a descriptive
 * SessionError, never a silent coercion.
 */
export const normalizeKeyMaterial = (input: KeyMaterialInput, expectedLength: number, label: string): Buffer => {
	let bytes: Buffer
	if (typeof input === 'string') {
		const compact = input.replace(/\s+/g, '')
		if (!BASE64_SHAPE.test(compact) || compact.length % 4 !== 0) {
			throw new SessionError('bad-key-material', `${label} is a string but not valid base64 — key material must be raw bytes or base64`, {
				label
			})
		}

		bytes = Buffer.from(compact, 'base64')
	} else if (input instanceof Uint8Array) {
		bytes = Buffer.from(input)
	} else {
		throw new SessionError('bad-key-material', `${label} has unsupported type ${typeof input} — expected bytes or a base64 string`, {
			label
		})
	}

	if (bytes.length !== expectedLength) {
		throw new SessionError('bad-key-material', `${label} must be ${expectedLength} bytes after decoding, got ${bytes.length}`, {
			label,
			expected: expectedLength,
			actual: bytes.length
		})
	}

	return bytes
}

const normalizePair = (pair: RawKeyPair, label: string): KeyPairBytes => {
	if (!pair || typeof pair !== 'object') {
		throw new SessionError('bad-credentials', `credentials are missing the ${label} key pair`)
	}

	return {
		publicKey: normalizeKeyMaterial(pair.public, 32, `${label}.public`),
		privateKey: normalizeKeyMaterial(pair.private, 32, `${label}.private`)
	}
}

/**
 * THE normalization boundary. Converts host-supplied raw credentials into
 * validated Credentials, or throws a descriptive SessionError naming the
 * offending field. Partial restores fail here, loudly, instead of deep
 * inside the handshake.
 */
export const normalizeCredentials = (raw: RawCredentials): Credentials => {
	if (!raw || typeof raw !== 'object') {
		throw new SessionError('bad-credentials', 'credentials are missing or not an object')
	}

	const identityKey = normalizePair(raw.identityKey, 'identityKey')
	const noiseKey = normalizePair(raw.noiseKey, 'noiseKey')
	if (!Number.isInteger(raw.registrationId) || raw.registrationId < 0 || raw.registrationId > 16383) {
		throw new SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${String(raw.registrationId)}`)
	}

	const creds: Credentials = { identityKey, noiseKey, registrationId: raw.registrationId }
	if (raw.me) {
		if (typeof raw.me.id !== 'string' || raw.me.id.length === 0) {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a non-empty string')
		}

		if (raw.me.name !== undefined && typeof raw.me.name !== 'string') {
			throw new SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof raw.me.name}`)
		}

		creds.me = { id: raw.me.id, ...(raw.me.name !== undefined ? { name: raw.me.name } : {}) }
	}

	if (raw.advSecretKey !== undefined) {
		creds.advSecretKey = normalizeKeyMaterial(raw.advSecretKey, 32, 'advSecretKey')
	}

	if (raw.accountDetails !== undefined) {
		if (!(raw.accountDetails instanceof Uint8Array)) {
			throw new SessionError('bad-credentials', 'credentials.accountDetails must be bytes')
		}

		if (raw.accountDetails.length > MAX_ACCOUNT_DETAILS_BYTES) {
			throw new SessionError(
				'bad-credentials',
				`credentials.accountDetails is ${raw.accountDetails.length} bytes, above the ${MAX_ACCOUNT_DETAILS_BYTES}-byte cap`
			)
		}

		creds.accountDetails = Buffer.from(raw.accountDetails)
	}

	if (raw.pairingCode !== undefined) {
		if (typeof raw.pairingCode !== 'string' || raw.pairingCode.length === 0) {
			throw new SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string')
		}

		creds.pairingCode = raw.pairingCode
	}

	if (raw.pairingEphemeralKeyPair !== undefined) {
		creds.pairingEphemeralKeyPair = normalizePair(raw.pairingEphemeralKeyPair, 'pairingEphemeralKeyPair')
	}

	if (raw.pairingCodeRef !== undefined) {
		if (!(raw.pairingCodeRef instanceof Uint8Array) || raw.pairingCodeRef.length === 0 || raw.pairingCodeRef.length > MAX_ACCOUNT_DETAILS_BYTES) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap')
		}

		creds.pairingCodeRef = Buffer.from(raw.pairingCodeRef)
	}

	if (raw.pairingCodeGeneratedAt !== undefined) {
		if (!Number.isFinite(raw.pairingCodeGeneratedAt) || raw.pairingCodeGeneratedAt < 0) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be a finite non-negative timestamp')
		}

		creds.pairingCodeGeneratedAt = raw.pairingCodeGeneratedAt
	}

	return creds
}

const requirePairShape = (pair: KeyPairBytes, label: string): void => {
	if (!pair || typeof pair !== 'object' || !(pair.publicKey instanceof Uint8Array) || !(pair.privateKey instanceof Uint8Array)) {
		throw new SessionError('bad-credentials', `credentials.${label} must be a key pair of byte arrays`)
	}
}

/** Deep-copies validated credentials so snapshots cannot be mutated through the original. */
export const snapshotCredentials = (creds: Credentials): Credentials => {
	// The input claims to be validated Credentials, but a hand-assembled
	// object from a JS host may not be: dereferencing it blindly would
	// leak a raw TypeError, and Buffer.from on a string field would
	// silently re-encode it as UTF-8 key material.
	if (!creds || typeof creds !== 'object') {
		throw new SessionError('bad-credentials', 'cannot snapshot missing or non-object credentials')
	}

	requirePairShape(creds.identityKey, 'identityKey')
	requirePairShape(creds.noiseKey, 'noiseKey')
	if (creds.advSecretKey !== undefined && !(creds.advSecretKey instanceof Uint8Array)) {
		throw new SessionError('bad-credentials', 'credentials.advSecretKey must be bytes')
	}

	if (creds.accountDetails !== undefined && !(creds.accountDetails instanceof Uint8Array)) {
		throw new SessionError('bad-credentials', 'credentials.accountDetails must be bytes')
	}

	const copy: Credentials = {
		identityKey: {
			publicKey: Buffer.from(creds.identityKey.publicKey),
			privateKey: Buffer.from(creds.identityKey.privateKey)
		},
		noiseKey: {
			publicKey: Buffer.from(creds.noiseKey.publicKey),
			privateKey: Buffer.from(creds.noiseKey.privateKey)
		},
		registrationId: creds.registrationId
	}
	if (creds.me) {
		copy.me = { ...creds.me }
	}

	if (creds.advSecretKey) {
		copy.advSecretKey = Buffer.from(creds.advSecretKey)
	}

	if (creds.accountDetails) {
		copy.accountDetails = Buffer.from(creds.accountDetails)
	}

	if (creds.pairingCode !== undefined) {
		if (typeof creds.pairingCode !== 'string' || creds.pairingCode.length === 0) {
			throw new SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string')
		}

		copy.pairingCode = creds.pairingCode
	}

	if (creds.pairingEphemeralKeyPair !== undefined) {
		requirePairShape(creds.pairingEphemeralKeyPair, 'pairingEphemeralKeyPair')
		copy.pairingEphemeralKeyPair = {
			publicKey: Buffer.from(creds.pairingEphemeralKeyPair.publicKey),
			privateKey: Buffer.from(creds.pairingEphemeralKeyPair.privateKey)
		}
	}

	if (creds.pairingCodeRef !== undefined) {
		if (!(creds.pairingCodeRef instanceof Uint8Array)) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeRef must be bytes')
		}

		copy.pairingCodeRef = Buffer.from(creds.pairingCodeRef)
	}

	if (creds.pairingCodeGeneratedAt !== undefined) {
		if (!Number.isFinite(creds.pairingCodeGeneratedAt) || creds.pairingCodeGeneratedAt < 0) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be a finite non-negative timestamp')
		}

		copy.pairingCodeGeneratedAt = creds.pairingCodeGeneratedAt
	}

	return copy
}

/** Persistence boundary for credentials. Implementations must store atomically. */
export interface CredsStore {
	load(): Promise<Credentials | undefined>
	save(creds: Credentials): Promise<void>
	clear(): Promise<void>
}

/**
 * The persistent shape of the pairing attempt window (spec
 * pairing-state-machine.md Bagian 9/10): how many attempts the running
 * window has consumed and when it started. Kept beside the credentials
 * — the budget is per creds identity — but separate from the credential
 * material itself, which the normalization boundary above owns.
 */
export interface PairingAttemptWindow {
	attempts: number
	windowStartedAt: number
}

/**
 * Optional companion contract for a CredsStore that also persists the
 * pairing attempt window, so the attempt budget survives a process
 * restart (spec Bagian 9/10). Stores that do not implement it simply
 * leave the budget in-memory for the life of the process.
 */
export interface PairingWindowStore {
	loadPairingWindow(): Promise<PairingAttemptWindow | undefined>
	savePairingWindow(window: PairingAttemptWindow): Promise<void>
	clearPairingWindow(): Promise<void>
}

const assertPairingWindowShape = (window: PairingAttemptWindow): void => {
	if (
		!window ||
		typeof window !== 'object' ||
		!Number.isInteger(window.attempts) ||
		window.attempts < 0 ||
		!Number.isFinite(window.windowStartedAt) ||
		window.windowStartedAt < 0
	) {
		throw new SessionError('bad-pairing-window', 'a pairing attempt window needs a non-negative integer attempts count and a finite windowStartedAt')
	}
}

/**
 * In-memory CredsStore. Saves and loads pass through snapshot copies, so a
 * caller mutating its own object can never corrupt the stored state, and
 * rollback is always "save the previous snapshot again".
 */
export class MemoryCredsStore implements CredsStore, PairingWindowStore {
	private stored: Credentials | undefined
	private pairingWindow: PairingAttemptWindow | undefined

	async loadPairingWindow(): Promise<PairingAttemptWindow | undefined> {
		return this.pairingWindow ? { ...this.pairingWindow } : undefined
	}

	async savePairingWindow(window: PairingAttemptWindow): Promise<void> {
		assertPairingWindowShape(window)
		// Monotonic guard (HB-732), mirroring the auth-state adapter:
		// window writes are issued fire-and-forget and can land out of
		// order on an async backend, so a stale write — an earlier
		// window start, or a lower attempt count within the same
		// window — must not overwrite a newer stored window and refund
		// pairing attempts after a restart. The cleared state
		// (windowStartedAt 0, written by reset/validation) is never
		// stale: it carries no window to be older than.
		const current = this.pairingWindow
		if (
			window.windowStartedAt !== 0 &&
			current !== undefined &&
			current.windowStartedAt !== 0 &&
			(window.windowStartedAt < current.windowStartedAt ||
				(window.windowStartedAt === current.windowStartedAt && window.attempts < current.attempts))
		) {
			return
		}

		this.pairingWindow = { attempts: window.attempts, windowStartedAt: window.windowStartedAt }
	}

	async clearPairingWindow(): Promise<void> {
		this.pairingWindow = undefined
	}

	async load(): Promise<Credentials | undefined> {
		return this.stored ? snapshotCredentials(this.stored) : undefined
	}

	async save(creds: Credentials): Promise<void> {
		// Guard the shape before dereferencing it into the raw view below:
		// a null or pair-less object from a JS host must fail with the
		// structured boundary error, not a raw TypeError.
		if (!creds || typeof creds !== 'object' || !creds.identityKey || typeof creds.identityKey !== 'object' || !creds.noiseKey || typeof creds.noiseKey !== 'object') {
			throw new SessionError('bad-credentials', 'cannot save credentials without identityKey and noiseKey pairs')
		}

		// Re-run the normalization boundary on the way in: a Credentials
		// object assembled by hand is validated exactly like raw input.
		const rawView: RawCredentials = {
			identityKey: { public: creds.identityKey.publicKey, private: creds.identityKey.privateKey },
			noiseKey: { public: creds.noiseKey.publicKey, private: creds.noiseKey.privateKey },
			registrationId: creds.registrationId,
			...(creds.me ? { me: creds.me } : {}),
			...(creds.advSecretKey ? { advSecretKey: creds.advSecretKey } : {}),
			...(creds.accountDetails ? { accountDetails: creds.accountDetails } : {}),
			...(creds.pairingCode !== undefined ? { pairingCode: creds.pairingCode } : {}),
			...(creds.pairingEphemeralKeyPair
				? {
						pairingEphemeralKeyPair: {
							public: creds.pairingEphemeralKeyPair.publicKey,
							private: creds.pairingEphemeralKeyPair.privateKey
						}
					}
				: {}),
			...(creds.pairingCodeRef ? { pairingCodeRef: creds.pairingCodeRef } : {}),
			...(creds.pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt: creds.pairingCodeGeneratedAt } : {})
		}
		this.stored = snapshotCredentials(normalizeCredentials(rawView))
	}

	async clear(): Promise<void> {
		this.stored = undefined
	}
}
