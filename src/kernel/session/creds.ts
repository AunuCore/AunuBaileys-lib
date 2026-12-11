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

// HB-1004 addendum 69: an own-property `length`/`byteLength` shadow
// on a host-supplied Uint8Array lies about the view size — a 1-byte
// array claiming 32 passed the exact-length guards below, and
// Buffer.from then copied bytes from outside the view. The intrinsic
// TypedArray getter reads the real view length; copies are taken
// through subarray clamped to that length for the same reason.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array).prototype as object,
	'byteLength'
)?.get as ((this: Uint8Array) => number) | undefined

const intrinsicByteLength = (bytes: Uint8Array): number =>
	typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength

const copyBytes = (bytes: Uint8Array): Buffer => Buffer.from(bytes.subarray(0, intrinsicByteLength(bytes)))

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
		// HB-982 addendum 15: judge the encoded length before the
		// whitespace strip / base64 decode materialize copies of an
		// arbitrarily large string. The cap allows generous
		// whitespace padding around the canonical encoding.
		const maxEncodedChars = Math.ceil(expectedLength / 3) * 4 * 4 + 64
		if (input.length > maxEncodedChars) {
			throw new SessionError('bad-key-material', `${label} exceeds the maximum encoded length for ${expectedLength} bytes of key material`, {
				label,
				expected: expectedLength,
				actual: input.length
			})
		}

		const compact = input.replace(/\s+/g, '')
		if (!BASE64_SHAPE.test(compact) || compact.length % 4 !== 0) {
			throw new SessionError('bad-key-material', `${label} is a string but not valid base64 — key material must be raw bytes or base64`, {
				label
			})
		}

		bytes = Buffer.from(compact, 'base64')
	} else if (input instanceof Uint8Array) {
		// HB-982 addendum 15: exact-length verdict before the copy.
		// HB-1004 addendum 69: judged on the intrinsic length, never
		// a shadowed own-property claim.
		const actual = intrinsicByteLength(input)
		if (actual !== expectedLength) {
			throw new SessionError('bad-key-material', `${label} must be ${expectedLength} bytes after decoding, got ${actual}`, {
				label,
				expected: expectedLength,
				actual
			})
		}

		bytes = copyBytes(input)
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

	// HB-1004 add. 18: read each field once; a getter changing
	// between a validation read and a use read must not substitute
	// unvalidated material for the value that was checked.
	const publicMaterial = pair.public
	const privateMaterial = pair.private
	return {
		publicKey: normalizeKeyMaterial(publicMaterial, 32, `${label}.public`),
		privateKey: normalizeKeyMaterial(privateMaterial, 32, `${label}.private`)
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

	// HB-1004 add. 18: snapshot every field exactly once into a
	// local, then validate and store that local. The previous shape
	// validated one read of a field and stored a later read, so a
	// getter that changed between reads smuggled an out-of-range
	// registrationId, an empty me.id, or string key material past
	// this boundary.
	const identityKeyRaw = raw.identityKey
	const noiseKeyRaw = raw.noiseKey
	const registrationId = raw.registrationId
	const meRaw = raw.me
	const advSecretKeyRaw = raw.advSecretKey
	const accountDetailsRaw = raw.accountDetails
	const pairingCodeRaw = raw.pairingCode
	const pairingEphemeralRaw = raw.pairingEphemeralKeyPair
	const pairingCodeRefRaw = raw.pairingCodeRef
	const pairingCodeGeneratedAtRaw = raw.pairingCodeGeneratedAt
	const identityKey = normalizePair(identityKeyRaw, 'identityKey')
	const noiseKey = normalizePair(noiseKeyRaw, 'noiseKey')
	if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 16383) {
		throw new SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${String(registrationId)}`)
	}

	const creds: Credentials = { identityKey, noiseKey, registrationId }
	if (meRaw) {
		const meId = meRaw.id
		const meName = meRaw.name
		// HB-1018 addendum 4: whitespace is not an identity.
		if (typeof meId !== 'string' || meId.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(meId)) {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a non-empty string')
		}

		if (meName !== undefined && typeof meName !== 'string') {
			throw new SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof meName}`)
		}

		creds.me = { id: meId, ...(meName !== undefined ? { name: meName } : {}) }
	}

	if (advSecretKeyRaw !== undefined) {
		creds.advSecretKey = normalizeKeyMaterial(advSecretKeyRaw, 32, 'advSecretKey')
	}

	if (accountDetailsRaw !== undefined) {
		// HB-717 add. 2: a 0-byte blob encoded to an empty base64
		// string the adapter load path refuses as corrupt, so a
		// save here could never be read back. Reject it at this
		// boundary, like pairingCodeRef below.
		if (!(accountDetailsRaw instanceof Uint8Array) || intrinsicByteLength(accountDetailsRaw) === 0) {
			throw new SessionError('bad-credentials', 'credentials.accountDetails must be non-empty bytes')
		}

		// HB-1004 addendum 69: intrinsic length — a shadowed claim
		// under the cap used to reach Buffer.from with a multi-MiB
		// view and escape as a raw RangeError.
		if (intrinsicByteLength(accountDetailsRaw) > MAX_ACCOUNT_DETAILS_BYTES) {
			throw new SessionError(
				'bad-credentials',
				`credentials.accountDetails is ${intrinsicByteLength(accountDetailsRaw)} bytes, above the ${MAX_ACCOUNT_DETAILS_BYTES}-byte cap`
			)
		}

		creds.accountDetails = copyBytes(accountDetailsRaw)
	}

	if (pairingCodeRaw !== undefined) {
		if (typeof pairingCodeRaw !== 'string' || pairingCodeRaw.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(pairingCodeRaw)) {
			throw new SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string')
		}

		creds.pairingCode = pairingCodeRaw
	}

	if (pairingEphemeralRaw !== undefined) {
		creds.pairingEphemeralKeyPair = normalizePair(pairingEphemeralRaw, 'pairingEphemeralKeyPair')
	}

	if (pairingCodeRefRaw !== undefined) {
		if (
			!(pairingCodeRefRaw instanceof Uint8Array) ||
			intrinsicByteLength(pairingCodeRefRaw) === 0 ||
			intrinsicByteLength(pairingCodeRefRaw) > MAX_ACCOUNT_DETAILS_BYTES
		) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap')
		}

		creds.pairingCodeRef = copyBytes(pairingCodeRefRaw)
	}

	if (pairingCodeGeneratedAtRaw !== undefined) {
		if (!Number.isFinite(pairingCodeGeneratedAtRaw) || pairingCodeGeneratedAtRaw < 0) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be a finite non-negative timestamp')
		}

		creds.pairingCodeGeneratedAt = pairingCodeGeneratedAtRaw
	}

	return creds
}

const requirePairShape = (pair: KeyPairBytes, label: string): KeyPairBytes => {
	// HB-1004 add. 18/27: read publicKey/privateKey once and hand
	// the validated locals back, so the copy is made from the same
	// values that passed the shape check.
	const publicKey = pair && typeof pair === 'object' ? pair.publicKey : undefined
	const privateKey = pair && typeof pair === 'object' ? pair.privateKey : undefined
	// HB-975 add. 4: length is part of the shape — a 1-byte key
	// used to snapshot cleanly and only fail deep in the handshake.
	if (
		!(publicKey instanceof Uint8Array) ||
		intrinsicByteLength(publicKey) !== 32 ||
		!(privateKey instanceof Uint8Array) ||
		intrinsicByteLength(privateKey) !== 32
	) {
		throw new SessionError('bad-credentials', `credentials.${label} must be a key pair of 32-byte arrays`)
	}

	return { publicKey, privateKey }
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

	// HB-1004 add. 18/27: snapshot every field exactly once, then
	// validate and copy that local — a getter changing between the
	// check and the copy used to store string bytes as key material.
	const identityPair = requirePairShape(creds.identityKey, 'identityKey')
	const noisePair = requirePairShape(creds.noiseKey, 'noiseKey')
	const registrationId = creds.registrationId
	const meRaw = creds.me
	const advSecretKeyRaw = creds.advSecretKey
	const accountDetailsRaw = creds.accountDetails
	const pairingCodeRaw = creds.pairingCode
	const pairingEphemeralRaw = creds.pairingEphemeralKeyPair
	const pairingCodeRefRaw = creds.pairingCodeRef
	const pairingCodeGeneratedAtRaw = creds.pairingCodeGeneratedAt
	// HB-975 add. 4: snapshot validation matches normalizeCredentials
	// — registrationId range, me shape, and the byte-field lengths
	// were previously unchecked here, so a hand-assembled object
	// with a string registrationId or numeric me.id snapshotted
	// cleanly and poisoned every later consumer.
	if (!Number.isInteger(registrationId) || registrationId < 0 || registrationId > 16383) {
		throw new SessionError('bad-credentials', `registrationId must be an integer in [0, 16383], got ${String(registrationId)}`)
	}

	if (advSecretKeyRaw !== undefined && (!(advSecretKeyRaw instanceof Uint8Array) || intrinsicByteLength(advSecretKeyRaw) !== 32)) {
		throw new SessionError('bad-credentials', 'credentials.advSecretKey must be 32 bytes')
	}

	if (
		accountDetailsRaw !== undefined &&
		(!(accountDetailsRaw instanceof Uint8Array) ||
			intrinsicByteLength(accountDetailsRaw) === 0 ||
			intrinsicByteLength(accountDetailsRaw) > MAX_ACCOUNT_DETAILS_BYTES)
	) {
		throw new SessionError('bad-credentials', 'credentials.accountDetails must be non-empty bytes within the size cap')
	}

	const copy: Credentials = {
		identityKey: {
			publicKey: copyBytes(identityPair.publicKey),
			privateKey: copyBytes(identityPair.privateKey)
		},
		noiseKey: {
			publicKey: copyBytes(noisePair.publicKey),
			privateKey: copyBytes(noisePair.privateKey)
		},
		registrationId
	}
	if (meRaw) {
		if (typeof meRaw !== 'object') {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a non-empty string')
		}

		const meId = meRaw.id
		const meName = meRaw.name
		// HB-1018 addendum 4: whitespace is not an identity.
		if (typeof meId !== 'string' || meId.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(meId)) {
			throw new SessionError('bad-credentials', 'credentials.me.id must be a non-empty string')
		}

		if (meName !== undefined && typeof meName !== 'string') {
			throw new SessionError('bad-credentials', `credentials.me.name must be a string, got ${typeof meName}`)
		}

		copy.me = { id: meId, ...(meName !== undefined ? { name: meName } : {}) }
	}

	if (advSecretKeyRaw) {
		copy.advSecretKey = copyBytes(advSecretKeyRaw)
	}

	if (accountDetailsRaw) {
		copy.accountDetails = copyBytes(accountDetailsRaw)
	}

	if (pairingCodeRaw !== undefined) {
		if (typeof pairingCodeRaw !== 'string' || pairingCodeRaw.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(pairingCodeRaw)) {
			throw new SessionError('bad-credentials', 'credentials.pairingCode must be a non-empty string')
		}

		copy.pairingCode = pairingCodeRaw
	}

	if (pairingEphemeralRaw !== undefined) {
		const ephemeralPair = requirePairShape(pairingEphemeralRaw, 'pairingEphemeralKeyPair')
		copy.pairingEphemeralKeyPair = {
			publicKey: copyBytes(ephemeralPair.publicKey),
			privateKey: copyBytes(ephemeralPair.privateKey)
		}
	}

	if (pairingCodeRefRaw !== undefined) {
		if (
			!(pairingCodeRefRaw instanceof Uint8Array) ||
			intrinsicByteLength(pairingCodeRefRaw) === 0 ||
			intrinsicByteLength(pairingCodeRefRaw) > MAX_ACCOUNT_DETAILS_BYTES
		) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeRef must be non-empty bytes within the size cap')
		}

		copy.pairingCodeRef = copyBytes(pairingCodeRefRaw)
	}

	if (pairingCodeGeneratedAtRaw !== undefined) {
		if (!Number.isFinite(pairingCodeGeneratedAtRaw) || pairingCodeGeneratedAtRaw < 0) {
			throw new SessionError('bad-credentials', 'credentials.pairingCodeGeneratedAt must be a finite non-negative timestamp')
		}

		copy.pairingCodeGeneratedAt = pairingCodeGeneratedAtRaw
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

/**
 * HB-907 addendum 1: how far ahead of the local clock a pairing
 * window start may sit before it counts as corrupt rather than
 * clock skew. A start years in the future (persisted under a skewed
 * clock that was later corrected, a hand-written or corrupt record)
 * used to be accepted by both bundled stores, after which the
 * HB-732 monotonic guard silently dropped every real save — and
 * the clamped snapshot a restarted machine persists — as stale,
 * re-latching `failed` on every restart forever. Saves carrying a
 * far-future start are refused, and a stored far-future start is
 * treated as absent by the monotonic guard (the HB-860 pattern:
 * overwriting is the recovery), so a real or clamped save lands.
 */
export const PAIRING_WINDOW_MAX_FUTURE_SKEW_MS = 5 * 60_000

export const isFarFuturePairingWindowStart = (windowStartedAt: number, now: number = Date.now()): boolean =>
	windowStartedAt > now + PAIRING_WINDOW_MAX_FUTURE_SKEW_MS

const assertPairingWindowShape = (window: PairingAttemptWindow): PairingAttemptWindow => {
	// HB-1004 add. 22: read attempts/windowStartedAt once and return
	// the validated snapshot; storing a later read let a changing
	// getter persist a window this same store then refused to load.
	const attempts = window && typeof window === 'object' ? window.attempts : undefined
	const windowStartedAt = window && typeof window === 'object' ? window.windowStartedAt : undefined
	if (
		typeof attempts !== 'number' ||
		!Number.isSafeInteger(attempts) ||
		attempts < 0 ||
		typeof windowStartedAt !== 'number' ||
		!Number.isFinite(windowStartedAt) ||
		windowStartedAt < 0 ||
		isFarFuturePairingWindowStart(windowStartedAt)
	) {
		throw new SessionError(
			'bad-pairing-window',
			'a pairing attempt window needs a non-negative integer attempts count and a finite windowStartedAt that is not far in the future'
		)
	}

	return { attempts, windowStartedAt }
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
		const snapshot = assertPairingWindowShape(window)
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
			snapshot.windowStartedAt !== 0 &&
			current !== undefined &&
			current.windowStartedAt !== 0 &&
			// HB-907 addendum 1: a stored far-future start is corrupt,
			// not newer — it must not veto the real/clamped save that
			// recovers the budget (see PAIRING_WINDOW_MAX_FUTURE_SKEW_MS).
			!isFarFuturePairingWindowStart(current.windowStartedAt) &&
			(snapshot.windowStartedAt < current.windowStartedAt ||
				(snapshot.windowStartedAt === current.windowStartedAt && snapshot.attempts < current.attempts))
		) {
			return
		}

		this.pairingWindow = snapshot
	}

	async clearPairingWindow(): Promise<void> {
		this.pairingWindow = undefined
	}

	async load(): Promise<Credentials | undefined> {
		return this.stored ? snapshotCredentials(this.stored) : undefined
	}

	async save(creds: Credentials): Promise<void> {
		// HB-1004 add. 22/39: read each pair and field exactly once
		// into locals. The previous shape guarded one read of
		// identityKey/noiseKey/pairingEphemeralKeyPair and dereferenced
		// a later read, so a getter returning a pair then null threw
		// a raw TypeError past the structured guard.
		const identityKey = creds && typeof creds === 'object' ? creds.identityKey : undefined
		const noiseKey = creds && typeof creds === 'object' ? creds.noiseKey : undefined
		if (!identityKey || typeof identityKey !== 'object' || !noiseKey || typeof noiseKey !== 'object') {
			throw new SessionError('bad-credentials', 'cannot save credentials without identityKey and noiseKey pairs')
		}

		const identityPublic = identityKey.publicKey
		const identityPrivate = identityKey.privateKey
		const noisePublic = noiseKey.publicKey
		const noisePrivate = noiseKey.privateKey
		const registrationId = creds.registrationId
		const me = creds.me
		const advSecretKey = creds.advSecretKey
		const accountDetails = creds.accountDetails
		const pairingCode = creds.pairingCode
		const pairingEphemeralKeyPair = creds.pairingEphemeralKeyPair
		const pairingCodeRef = creds.pairingCodeRef
		const pairingCodeGeneratedAt = creds.pairingCodeGeneratedAt
		const ephemeralPublic = pairingEphemeralKeyPair ? pairingEphemeralKeyPair.publicKey : undefined
		const ephemeralPrivate = pairingEphemeralKeyPair ? pairingEphemeralKeyPair.privateKey : undefined
		// Re-run the normalization boundary on the way in: a Credentials
		// object assembled by hand is validated exactly like raw input.
		const rawView: RawCredentials = {
			identityKey: { public: identityPublic, private: identityPrivate },
			noiseKey: { public: noisePublic, private: noisePrivate },
			registrationId,
			...(me ? { me } : {}),
			...(advSecretKey ? { advSecretKey } : {}),
			...(accountDetails ? { accountDetails } : {}),
			...(pairingCode !== undefined ? { pairingCode } : {}),
			...(pairingEphemeralKeyPair
				? {
						pairingEphemeralKeyPair: {
							public: ephemeralPublic as Uint8Array,
							private: ephemeralPrivate as Uint8Array
						}
					}
				: {}),
			...(pairingCodeRef ? { pairingCodeRef } : {}),
			...(pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt } : {})
		}
		this.stored = snapshotCredentials(normalizeCredentials(rawView))
	}

	async clear(): Promise<void> {
		this.stored = undefined
	}
}
