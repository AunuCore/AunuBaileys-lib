// Pluggable persistence contract for the signal layer.
//
// The provider keeps no state of its own beyond an identity-bootstrap
// memo: identity material, pre-keys, 1:1 sessions, peer trust records
// and group sender-key states all live behind this interface, so a
// host can back the provider with memory, disk, or a database without
// the provider noticing. Session records are stored as an opaque
// serialized string produced by the engine — the store never needs to
// understand their contents.

import { createHash, createPrivateKey, createPublicKey, diffieHellman, type KeyObject } from 'node:crypto'

import { SignalError } from '../kernel/errors.js'
import { isBlacklistedCurvePoint, isPubliclyDerivableX25519PrivateKey } from '../kernel/session/crypto.js'
import { engine } from './engine-api.js'

// HB-1004 addenda 66/69: an own-property `length`/`byteLength`
// shadow on a host-supplied Uint8Array lies about the view size —
// a 1-byte array claiming 33 passed exact-length guards, and
// Buffer.from then copied bytes from outside the view. The
// intrinsic TypedArray getter reads the real view length.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array).prototype as object,
	'byteLength'
)?.get as ((this: Uint8Array) => number) | undefined

/**
 * The definitive-refusal judgement the signal boundaries
 * share (fix2326-fix2332): acknowledged === false, or a
 * non-empty error/errors field beside whatever lawful
 * material the value carries — record, array, entry or
 * bytes alike. The empty domain (0, '', [], false, null,
 * undefined) is not definitive, and a throwing field getter
 * proves nothing and is guarded.
 */
const hasDefinitiveRefusalFields = (value: unknown): boolean => {
	if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
		return false
	}
	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		const error = record.error
		const errors = record.errors
		return (
			record.acknowledged === false ||
			(error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
			(errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0))
		)
	} catch {
		return false
	}
}

/**
 * fix2386 (HB-625 addendum 41): the fail callback is itself
 * a judged carrier at every consistency guard below — a
 * lawful callback beside a definitive field was accepted
 * and invoked on the failure path, and an error-only
 * callback escaped as a raw TypeError. The tainted callback
 * must not run the guard or report its verdict, so the
 * refusal is the structured invalid-record verdict itself,
 * raised before the guard reads anything else.
 */
const assertFailCallbackNotDefinitive = (fail: (reason: string) => never): void => {
	if (hasDefinitiveRefusalFields(fail)) {
		throw new SignalError('invalid-record', 'a consistency fail callback carries a definitive refusal')
	}
}

/**
 * The view's real byte length, immune to own-property shadowing.
 * HB-1004 addendum 146: the intrinsic getter throws a raw
 * TypeError on a Proxy-wrapped view (incompatible receiver);
 * that is malformed key material, refused structurally.
 */
export const intrinsicByteLength = (bytes: Uint8Array): number => {
	// fix2331 (HB-625 addendum 36): lawful bytes carrying a
	// definitive field are material declared failed, measured
	// no more than a view that cannot be measured at all.
	if (hasDefinitiveRefusalFields(bytes)) {
		throw new SignalError('invalid-record', 'key material carries a definitive refusal')
	}
	try {
		return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength
	} catch {
		throw new SignalError('invalid-record', 'key material could not be measured (not a genuine byte view)')
	}
}
import type { GroupSenderKeyHolders, PreKeyRecord, SignedPreKeyRecord } from './provider.js'

/**
 * HB-609 addendum 75: a small-order Curve25519 u-coordinate is not
 * a public key anyone holds the private half of — every DH against
 * it collapses to the all-zero secret, so the engine fails later
 * as a generic decrypt/session failure and the caller counts a
 * strike against a healthy session. The shape checks (33 bytes,
 * 0x05 prefix, non-zero) let u=1 and u=p-1 through at every
 * boundary. One fixed test scalar probes the point: a small-order
 * point (including its non-canonical spellings, which X25519
 * reduces modulo p) makes the derivation throw or answer all
 * zeros, while every genuine key pair derives a non-zero secret.
 * The verdict is a pure function of the 32 u bytes.
 */
const LOW_ORDER_PROBE_PRIVATE_KEY: KeyObject = createPrivateKey({
	key: Buffer.concat([
		Buffer.from('302e020100300506032b656e04220420', 'hex'),
		Buffer.from('a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4', 'hex')
	]),
	format: 'der',
	type: 'pkcs8'
})
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
/** The X25519 base point (u = 9) as an SPKI public key, for pair derivation below. */
const X25519_BASE_POINT: KeyObject = createPublicKey({
	key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from([9, ...new Array<number>(31).fill(0)])]),
	format: 'der',
	type: 'spki'
})

/**
 * Whether `privateKey` derives `publicKey`: one native
 * X25519 agreement of the private key against the base
 * point, compared on the u-coordinate with bit 255 masked
 * (X25519 decode masks it, and the engine's sign + verify
 * pair proof accepted the same spellings). The public key
 * may arrive prefixed (33 bytes) or bare (32); anything
 * else is not a pair. Throws only on unmeasurable views —
 * callers fold that into their inconsistent verdict.
 */
const pairDerivesPublicKey = (publicKey: Uint8Array, privateKey: Uint8Array): boolean => {
	const publicLength = intrinsicByteLength(publicKey)
	if (intrinsicByteLength(privateKey) !== 32 || (publicLength !== 33 && publicLength !== 32)) {
		return false
	}

	const pub = new Uint8Array(publicKey)
	if (publicLength === 33 && pub[0] !== 0x05) {
		return false
	}

	const privateObject = createPrivateKey({
		key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(new Uint8Array(privateKey))]),
		format: 'der',
		type: 'pkcs8'
	})
	const derived = diffieHellman({ privateKey: privateObject, publicKey: X25519_BASE_POINT })
	const u = publicLength === 33 ? pub.subarray(1) : pub
	for (let index = 0; index < 32; index += 1) {
		const mask = index === 31 ? 0x7f : 0xff
		if (((derived[index] as number) & mask) !== ((u[index] as number) & mask)) {
			return false
		}
	}

	return true
}

// HB-982 addendum 156: the low-order verdict is a pure
// function of the 32 u bytes, but each verdict costs a DH.
// The session guard asks it for every chain key of a record
// (up to 256 chains x 128 entries), so a cap-legal record
// forced tens of thousands of DH operations per save/load
// and blocked the guard for seconds. Verdicts are memoised
// by the u bytes themselves (public material, no secret) in
// a bounded map, the pairVerdictCache discipline below: a
// repeated verdict is a map lookup, never a second DH.
const LOW_ORDER_VERDICT_CACHE_MAX = 8192
const lowOrderVerdictCache = new Map<string, boolean>()

export const isLowOrderCurvePoint = (uCoordinate: Uint8Array): boolean => {
	// fix2382 (HB-609 addendum 168): this predicate's refusal
	// verdict is true, like isZeroOrErasedFillBytes below —
	// definitive bytes answer true explicitly, not only via
	// the measure below throwing into the catch. A non-bytes
	// error-only value keeps its true through that catch.
	if (uCoordinate instanceof Uint8Array && hasDefinitiveRefusalFields(uCoordinate)) return true
	try {
		if (intrinsicByteLength(uCoordinate) !== 32) return true
		// HB-1004 addenda 263/271: judge an intrinsic copy.
		// Buffer.from on a caller view is safe, but the copy
		// makes the measured bytes the judged bytes even for
		// a view whose accessors lie about its contents.
		const u = new Uint8Array(uCoordinate)
		// HB-974 addendum 74: the twist points u=5/325/394
		// derive a non-zero secret under the probe below,
		// so the all-zero verdict accepted them as public
		// keys no genuine pair can own. The canonical
		// blacklist (field-normalised) refuses them here,
		// before the DH probe runs.
		if (isBlacklistedCurvePoint(u)) {
			return true
		}

		const cacheKey = Buffer.from(u).toString('hex')
		const cached = lowOrderVerdictCache.get(cacheKey)
		if (cached !== undefined) {
			return cached
		}

		const publicKey = createPublicKey({
			key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(u)]),
			format: 'der',
			type: 'spki'
		})
		const shared = diffieHellman({ privateKey: LOW_ORDER_PROBE_PRIVATE_KEY, publicKey })
		const verdict = shared.every((byte) => byte === 0)
		if (lowOrderVerdictCache.size >= LOW_ORDER_VERDICT_CACHE_MAX) {
			const oldest = lowOrderVerdictCache.keys().next().value
			if (oldest !== undefined) {
				lowOrderVerdictCache.delete(oldest)
			}
		}

		lowOrderVerdictCache.set(cacheKey, verdict)
		return verdict
	} catch {
		return true
	}
}

/**
 * HB-609 addendum 91: a Curve25519 u-coordinate is canonical
 * only below the field prime p = 2^255 - 19. The engine's
 * field arithmetic reduces modulo p (and masks bit 255), so
 * a non-canonical spelling (bit 255 set, or u in [p, 2^255))
 * is the SAME point to DH/verify but a different byte string
 * to every bytewise consumer — the TOFU pin, the distribution
 * signing-key compare, the chain map keys. A genuine key
 * pair's u is always canonical, so the shared predicate
 * refuses the alias spellings at every boundary at once.
 * The comparison runs on the little-endian bytes against
 * p's own little-endian spelling (0xed, then 0xff..0xff,
 * top byte 0x7f), most significant byte first.
 */
export const isCanonicalCurvePoint = (uCoordinate: Uint8Array): boolean => {
	// fix2331 (HB-625 addendum 36): a definitive field beside
	// a canonical u is not a public key to pin or compare.
	if (hasDefinitiveRefusalFields(uCoordinate)) return false
	try {
		if (intrinsicByteLength(uCoordinate) !== 32) return false
		const u = new Uint8Array(uCoordinate)
		const top = u[31] as number
		if (top > 0x7f) return false
		if (top < 0x7f) return true
		for (let index = 30; index >= 1; index -= 1) {
			const byte = u[index] as number
			if (byte < 0xff) return true
		}
		return (u[0] as number) < 0xed
	} catch {
		return false
	}
}

/**
 * HB-974 addendum 68: symmetric key material filled with one
 * corruption byte derives every message key from public
 * constants, exactly like the all-zero material addendum 57
 * refuses. The two fills corruption actually produces are
 * 0x00 (zero-filled memory, file holes) and 0xff (erased
 * flash); both are publicly derivable, so every boundary
 * that refused all-zero material refuses these fills too.
 */
export const isZeroOrErasedFillBytes = (bytes: Uint8Array): boolean => {
	// fix2331 (HB-625 addendum 36): this predicate's refusal
	// verdict is true — every caller refuses the material it
	// answers true for — so definitive bytes answer true
	// rather than laundering fill into an accepted false. A
	// non-bytes error-only value keeps its false: it is not
	// material at all, and shape guards judge it elsewhere.
	if (bytes instanceof Uint8Array && hasDefinitiveRefusalFields(bytes)) return true
	try {
		const copy = new Uint8Array(bytes)
		if (copy.byteLength === 0) return false
		const first = copy[0] as number
		if (first !== 0 && first !== 0xff) return false
		return copy.every((byte) => byte === first)
	} catch {
		return false
	}
}

/**
 * HB-974 addendum 67: a private key whose X25519 clamp lands
 * on the publicly known scalar 2^254 — the all-zero key and
 * its clamp twins (low three bits of byte 0 and every bit
 * but 254 clear) — derives a public key anyone can compute,
 * so its pair proof proves nothing: anyone can sign as this
 * identity, forge group messages, or derive its DH secrets.
 * Zero-filled store corruption must read as corruption, not
 * as a publicly derivable identity.
 *
 * HB-974 addendum 72: the same holds for a uniform-fill
 * private key (one corruption byte repeated 32 times) —
 * its clamped scalar is just as public, and the pair
 * proof passed because the stored public key was the
 * fill's own derivation. The verdict is the kernel's one
 * publicly-derivable predicate, shared with the creds
 * boundary (addendum 70) so every boundary refuses the
 * same family.
 */
export const isPubliclyDerivablePrivateKey = (privateKey: Uint8Array): boolean =>
	// fix2382 (HB-609 addendum 168): definitive private bytes
	// answer true, the refusal verdict every caller acts on,
	// instead of laundering declared-failed material into an
	// accepted false. A non-bytes error-only value keeps its
	// false: shape guards judge it elsewhere.
	(privateKey instanceof Uint8Array && hasDefinitiveRefusalFields(privateKey)) ||
	isPubliclyDerivableX25519PrivateKey(privateKey)

export interface StoredIdentityKeyPair {
	publicKey: Uint8Array
	privateKey: Uint8Array
}

/**
 * One sender-key state for a group: either our own sending state for
 * the group (signingPrivateKey present) or a peer's state learned from
 * their distribution message. `iteration` is the chain position the
 * stored `chainKey` corresponds to; `skippedMessageKeys` holds message
 * keys for iterations that were jumped over, oldest first.
 */
/**
 * HB-627 addenda 19/20: one inclusive range of iterations
 * (group) or counters (1:1) whose message keys were
 * evicted UNUSED. The scalar watermarks beside these
 * ranges cannot tell a consumed iteration interleaved
 * below the watermark from a genuinely shed one; the
 * ranges record exactly what was shed, so classification
 * by membership keeps consumed iterations on their replay
 * verdict. Ranges are kept sorted, disjoint and merged;
 * past the written cap the closest pair merges (bridging
 * the smallest gap) rather than dropping a verdict.
 */
export interface EvictedIterationRange {
	from: number
	through: number
}

export const MAX_EVICTED_RANGES = 256

export const mergeEvictedRanges = (ranges: EvictedIterationRange[]): EvictedIterationRange[] => {
	// fix2326 (HB-627 addendum 40): a definitive array or
	// entry is an eviction record declared failed, not one to
	// merge from — refused structured, where an error-only
	// value used to escape as a raw TypeError.
	if (hasDefinitiveRefusalFields(ranges) || (Array.isArray(ranges) && ranges.some((range) => hasDefinitiveRefusalFields(range)))) {
		throw new SignalError('invalid-record', 'evicted ranges carry a definitive refusal')
	}
	const sorted = [...ranges].sort((a, b) => a.from - b.from || a.through - b.through)
	const merged: EvictedIterationRange[] = []
	for (const range of sorted) {
		const last = merged[merged.length - 1]
		if (last !== undefined && range.from <= last.through + 1) {
			last.through = Math.max(last.through, range.through)
		} else {
			merged.push({ from: range.from, through: range.through })
		}
	}

	if (merged.length > MAX_EVICTED_RANGES) {
		// fix2072 (HB-982 addendum 240): the coarsening used to
		// rescan and splice once per reduction — quadratic in
		// the input count, so a foreign sparse range list
		// (20.000 disjoint ranges ~1s, 40.000 ~10,6s) froze the
		// event loop. Bridging a pair never changes the gaps
		// beside it, so the repeated closest-pair merge is
		// exactly "bridge the smallest gaps, lowest index
		// first on ties" — one gap sort decides every bridge
		// and the result is identical, in linearithmic time.
		const gaps = merged.slice(0, -1).map((range, index) => ({
			index,
			gap: (merged[index + 1] as EvictedIterationRange).from - range.through
		}))
		gaps.sort((a, b) => a.gap - b.gap || a.index - b.index)
		const bridged = new Set(gaps.slice(0, merged.length - MAX_EVICTED_RANGES).map((entry) => entry.index))
		const coarsened: EvictedIterationRange[] = []
		for (let index = 0; index < merged.length; index += 1) {
			const range = merged[index] as EvictedIterationRange
			const last = coarsened[coarsened.length - 1]
			if (last !== undefined && bridged.has(index - 1)) {
				last.through = range.through
			} else {
				coarsened.push({ from: range.from, through: range.through })
			}
		}

		return coarsened
	}

	return merged
}

/**
 * HB-982 addendum 155: membership is a bounded scan.
 * Ranges are written under MAX_EVICTED_RANGES, so an
 * over-cap list is a corrupt host value, never a
 * verdict source — examining past the cap only burns
 * CPU on the decrypt path (a 200.000-entry list was
 * scanned whole per message). The scan reads by index
 * under the same count-while-iterating budget, so a
 * hostile iterator is never consulted either.
 */
export const evictedRangesContain = (ranges: EvictedIterationRange[], iteration: number): boolean => {
	// fix2326 (HB-627 addendum 40): a definitive array or
	// entry answers false, the error-only verdict — a failed
	// eviction record proves no iteration was shed. The scan
	// stays inside the same examined budget, so a definitive
	// entry past a matching one still refuses the list.
	if (hasDefinitiveRefusalFields(ranges)) return false
	let examined = 0
	let contained = false
	for (let index = 0; index < ranges.length; index += 1) {
		examined += 1
		if (examined > MAX_EVICTED_RANGES) break
		const range = ranges[index] as EvictedIterationRange
		if (hasDefinitiveRefusalFields(range)) return false
		if (iteration >= range.from && iteration <= range.through) contained = true
	}

	return contained
}

export const noteEvictedRange = (
	ranges: EvictedIterationRange[] | undefined,
	from: number,
	through: number
): EvictedIterationRange[] => {
	// fix2326 (HB-627 addendum 40): judged before the no-op
	// span copies the ranges back — the spread into
	// mergeEvictedRanges would drop an array-level field, and
	// a definitive entry must not ride either path.
	if (hasDefinitiveRefusalFields(ranges) || (Array.isArray(ranges) && ranges.some((range) => hasDefinitiveRefusalFields(range)))) {
		throw new SignalError('invalid-record', 'evicted ranges carry a definitive refusal')
	}
	return from > through ? [...(ranges ?? [])] : mergeEvictedRanges([...(ranges ?? []), { from, through }])
}

/** The ranges a legacy scalar-only record stands for. */
export const legacyEvictedRanges = (evictedThrough: number | undefined): EvictedIterationRange[] =>
	evictedThrough === undefined ? [] : [{ from: 0, through: evictedThrough }]

/**
 * HB-627 addendum 26: the sender-key watermark and its
 * ranges are one record written two ways — production keeps
 * the scalar at the largest range end behind the oldest
 * retained skipped entry (syncSkippedEvictionScalar), and
 * classification reads the ranges when present. A foreign
 * state whose two spellings disagree (watermark 50 over
 * ranges [0..10], or empty ranges under a watermark)
 * inverts replay-vs-evicted classification for the
 * iterations between them, so the guards cross-check them:
 * empty ranges carry no watermark, and a present watermark
 * is exactly that largest range end.
 */
export const senderEvictionCoherent = (
	ranges: EvictedIterationRange[] | undefined,
	watermark: number | undefined,
	oldestRetainedIteration: number | undefined
): boolean => {
	// fix2327 (HB-627 addendum 41): a definitive array or
	// entry is incoherent, whatever the watermark says — the
	// false verdict callers already fail on, where an
	// error-only value used to escape as a raw TypeError.
	if (hasDefinitiveRefusalFields(ranges) || (Array.isArray(ranges) && ranges.some((range) => hasDefinitiveRefusalFields(range)))) {
		return false
	}
	if (ranges === undefined) return true
	if (ranges.length === 0) return watermark === undefined
	if (watermark === undefined) return true
	let expected: number | undefined
	for (const range of ranges) {
		if (oldestRetainedIteration === undefined || range.through < oldestRetainedIteration) {
			expected = expected === undefined ? range.through : Math.max(expected, range.through)
		}
	}

	return watermark === expected
}

/**
 * HB-627 addendum 26: the tombstone mirror of the sender
 * rule. A partial prune's ranges name exactly the counters
 * it shed, so their largest end is the watermark; a
 * whole-chain prune's ranges name only the slots the chain
 * still held, below its final counter, so any end at or
 * below the watermark coheres (the through bound itself is
 * checked beside this).
 */
export const tombstoneEvictionCoherent = (
	ranges: EvictedIterationRange[] | undefined,
	watermark: number,
	wholeChain: boolean
): boolean => {
	// fix2327 (HB-627 addendum 41): judged before the
	// whole-chain shortcut — a definitive eviction record
	// coheres with no watermark.
	if (hasDefinitiveRefusalFields(ranges) || (Array.isArray(ranges) && ranges.some((range) => hasDefinitiveRefusalFields(range)))) {
		return false
	}
	if (ranges === undefined || wholeChain) return true
	if (ranges.length === 0) return false
	let largestThrough = -1
	for (const range of ranges) {
		largestThrough = Math.max(largestThrough, range.through)
	}

	return largestThrough === watermark
}

export interface SenderKeyState {
	keyId: number
	iteration: number
	chainKey: Uint8Array
	signingPublicKey: Uint8Array
	signingPrivateKey?: Uint8Array
	skippedMessageKeys: Array<{ iteration: number; messageKey: Uint8Array }>
	/**
	 * HB-627 addendum 8: the highest iteration whose message key
	 * was evicted from `skippedMessageKeys` without ever being
	 * consumed (monotonic; absent when nothing was evicted). A
	 * chain jump retains only the newest 200 skipped keys, so a
	 * never-delivered message at or below this watermark finds no
	 * slot — the watermark is what tells that eviction apart from
	 * a genuine replay, whose key was consumed. It only ever
	 * advances over iterations evicted unused, and always sits
	 * behind `iteration`.
	 */
	skippedEvictedThrough?: number
	/**
	 * HB-627 addendum 19: the explicit evicted-unused
	 * ranges behind the watermark. When present,
	 * classification is by range membership — the scalar
	 * alone swept consumed iterations below it into the
	 * evicted verdict on every merge jump. Absent on
	 * legacy states, whose scalar keeps its meaning.
	 */
	skippedEvictedRanges?: EvictedIterationRange[]
	/**
	 * The distribution message for this chain as first created
	 * (iteration 0, original chain key), present on our own sending
	 * states. A chain's distribution is immutable: re-encoding it
	 * from the advanced state would hand a late recipient a chain
	 * that starts past the messages they missed, so re-sends use
	 * this snapshot, never a fresh encoding.
	 */
	distributionMessage?: Uint8Array
}

/**
 * HB-627 addendum 9: one prune tombstone for a 1:1 session record.
 * The record prune drops skipped message keys past the 200 budget
 * and whole receiving chains past the 64-chain budget; without a
 * mirror of that eviction, a never-delivered message whose key was
 * pruned reads as a replay (or a strike-class decrypt failure)
 * instead of the receipt-drawing corrupt-skipped-key outcome.
 * `chainId` is the record's chain key (the sender ratchet key,
 * base64); `evictedThrough` is the highest counter pruned without
 * use on that chain (for a whole-chain prune, the chain's final
 * counter); `wholeChain` marks a chain removed entire.
 */
export interface SessionPruneTombstone {
	chainId: string
	evictedThrough: number
	wholeChain: boolean
	/**
	 * HB-627 addendum 20: the explicit counters the prune
	 * evicted unused (for a whole-chain prune, the slots
	 * the chain held at removal). When present,
	 * classification is by range membership — the scalar
	 * alone swept consumed counters below it into the
	 * pruned verdict. Absent on legacy tombstones.
	 */
	evictedRanges?: EvictedIterationRange[]
}

/**
 * Copy semantics: a store MAY return live references to its stored
 * objects — only the bundled in-memory store copies on the way in
 * and out. Callers must therefore treat every loaded value as
 * read-only and copy it before mutating; the provider does exactly
 * that for sender-key states, whose load-modify-save cycles would
 * otherwise leak chain advances and skipped-key consumption into a
 * live-reference store when an operation fails before its save
 * (HB-559). Symmetrically, a store that keeps a saved object by
 * reference must expect its owner to keep treating its own copy as
 * authoritative until the next save.
 */
export interface SignalStore {
	loadIdentity(): Promise<StoredIdentityKeyPair | undefined>
	saveIdentity(identity: StoredIdentityKeyPair): Promise<void>
	loadRegistrationId(): Promise<number | undefined>
	saveRegistrationId(registrationId: number): Promise<void>
	loadPreKey(keyId: number): Promise<PreKeyRecord | undefined>
	savePreKey(record: PreKeyRecord): Promise<void>
	removePreKey(keyId: number): Promise<void>
	/** Ids of every one-time pre-key currently stored, in storage order. */
	preKeyIds(): Promise<number[]>
	/**
	 * With no keyId, returns the "current" signed pre-key, defined as
	 * the stored record with the HIGHEST keyId (HB-620/HB-624). Signed
	 * pre-key ids are minted monotonically, so the highest id is the
	 * latest generation; a deliberate re-save of an older id must not
	 * silently un-rotate the current key. Every implementation uses
	 * this one definition — which signed pre-key gets published must
	 * not depend on which backend a host picked.
	 */
	loadSignedPreKey(keyId?: number): Promise<SignedPreKeyRecord | undefined>
	saveSignedPreKey(record: SignedPreKeyRecord): Promise<void>
	/**
	 * Optional enumeration surface (HB-864): ids of every signed
	 * pre-key currently stored, in storage order. A reseed must
	 * re-mint each superseded signed pre-key under the new
	 * identity; without an enumeration the provider can only find
	 * them by probing every id from 1 to the current one — one
	 * store read per id in the whole id space ever used, however
	 * sparse the stored set actually is. A store that omits this
	 * keeps the probing fallback.
	 */
	signedPreKeyIds?(): Promise<number[]>
	loadSession(address: string): Promise<string | undefined>
	saveSession(address: string, serialized: string): Promise<void>
	/**
	 * Optional enumeration surface (HB-890): addresses of every
	 * stored 1:1 session record, in storage order. A reseed to a
	 * DIFFERENT identity invalidates every established session —
	 * the ratchet's MAC binds both parties' identity keys, so the
	 * records can never decrypt again — and the provider drops
	 * them through `removeSession` so the next message rebuilds
	 * from a fresh bundle instead of failing against a corpse.
	 * Only meaningful together with `removeSession`; a store that
	 * omits either keeps its sessions across a reseed.
	 */
	sessionAddresses?(): Promise<string[]>
	/**
	 * Optional enumeration surface (HB-890): canonical identifiers
	 * of every pinned peer identity, in storage order. The pins
	 * are keyed to the identity the reseed replaced, so they are
	 * dropped together with the sessions (see `sessionAddresses`);
	 * only meaningful together with `removePeerIdentity`.
	 */
	peerIdentityIds?(): Promise<string[]>
	loadPeerIdentity(identifier: string): Promise<Uint8Array | undefined>
	savePeerIdentity(identifier: string, identityKey: Uint8Array): Promise<void>
	/**
	 * Optional removal surface (HB-570): deletes the stored 1:1
	 * session record for `address` (the canonical `name.device`
	 * form). A store that omits this cannot support the provider's
	 * `resetPeer` recovery operation, which then fails loudly with
	 * `signal/reset-unsupported` instead of pretending to recover.
	 */
	removeSession?(address: string): Promise<void>
	/**
	 * Optional removal surface (HB-570): deletes the pinned peer
	 * identity (TOFU record) for the canonical identifier. Same
	 * support rule as `removeSession`.
	 */
	removePeerIdentity?(identifier: string): Promise<void>
	/**
	 * Optional durable slot for the one-time pre-key high-water mark
	 * (HB-528 facet 3): the highest one-time pre-key id ever minted
	 * against this store. The engine deletes a one-time pre-key when
	 * it is consumed, so the mark cannot be reconstructed from the
	 * stored ids — a store that persists it lets a restarted provider
	 * continue past every previously published id instead of
	 * re-minting a consumed one with different material. A store that
	 * omits this slot gets the in-memory mark only, which does not
	 * survive a provider restart. Saves are monotonic: a lower value
	 * never moves the stored mark backwards.
	 */
	loadPreKeyHighWater?(): Promise<number | undefined>
	savePreKeyHighWater?(mark: number): Promise<void>
	/**
	 * Optional durable slot for retired group sender-key ids
	 * (HB-695 addendum 2): the key ids a (group, sender) chain has
	 * already rotated away from, keyed by the provider's sender-key
	 * state key. The provider rejects a later distribution carrying
	 * a retired id as a stale backlog copy; keeping that list only
	 * in provider memory means a restart forgets it, accepts the
	 * stale chain, and then retires the LIVE id in its place — a
	 * self-sealing wedge. A store that persists this slot keeps the
	 * protection across provider restarts; a store that omits it
	 * gets the in-memory list only. The provider bounds the list to
	 * the last few ids per state key before saving.
	 */
	loadRetiredSenderKeyIds?(stateKey: string): Promise<number[] | undefined>
	saveRetiredSenderKeyIds?(stateKey: string, keyIds: number[]): Promise<void>
	/**
	 * Optional durable slot for the recorded holders of our own
	 * group sender-key chains (HB-1044 addendum 1), keyed by
	 * group id. The messaging layer detects a departed member
	 * by comparing the holders of the current chain against a
	 * send's member list and rotating on a shrink; keeping the
	 * holder snapshot only in service memory meant a restart
	 * reset the baseline to the current membership, so a
	 * member who left while the service was down was never
	 * detected and kept decrypting under the unrotated chain.
	 * A store that persists this slot keeps the detection
	 * across restarts; a store that omits it gets the
	 * provider's in-memory snapshot only. Saves replace the
	 * group's whole snapshot.
	 */
	loadGroupSenderKeyHolders?(groupId: string): Promise<GroupSenderKeyHolders | undefined>
	saveGroupSenderKeyHolders?(groupId: string, holders: GroupSenderKeyHolders): Promise<void>
	/**
	 * Optional enumeration surface (HB-975 addendum 60): state keys
	 * of every stored group sender-key state. Migration refuses a
	 * non-empty target store before its first write; without an
	 * enumeration a leftover sender-key state from a previous
	 * account cannot be told apart from an empty store, so a store
	 * that omits this keeps the identity/creds emptiness proof
	 * only.
	 */
	senderKeyStateKeys?(): Promise<string[]>
	loadSenderKeyState(stateKey: string): Promise<SenderKeyState | undefined>
	saveSenderKeyState(stateKey: string, state: SenderKeyState): Promise<void>
	/**
	 * Optional durable slot for 1:1 session prune tombstones
	 * (HB-627 addendum 9), keyed by session address. The provider
	 * records what its record prune evicted so a late message
	 * whose key was pruned unused classifies as corrupt-skipped-key
	 * (a receipt draws a re-send) instead of replayed-message or
	 * decrypt-failed. A store that omits this slot gets the
	 * provider's in-memory tombstones only, which do not survive
	 * a provider restart. Saves replace the address's whole list;
	 * the provider bounds it per address before saving.
	 */
	loadSessionPruneTombstones?(address: string): Promise<SessionPruneTombstone[] | undefined>
	saveSessionPruneTombstones?(address: string, tombstones: SessionPruneTombstone[]): Promise<void>
	/**
	 * Optional stored message-secret slot (HB-795 addendum 93):
	 * the 32-byte secret a stamped message carried, retained per
	 * (chat, message) so later edit/revoke handling can prove
	 * authorship. A store that omits the slot retains nothing;
	 * the provider's remember surface then refuses structured
	 * instead of pretending retention. HB-795 addendum 91: a
	 * save may carry the secret's expiry (epoch ms — status
	 * secrets live 24h, disappearing ones follow their
	 * message's expiration); the store owns enforcement, so a
	 * load past the expiry answers undefined and drops the
	 * record instead of handing back a secret whose message
	 * is gone.
	 */
	saveMessageSecret?(chatId: string, messageId: string, secret: Uint8Array, expiresAtMs?: number): Promise<void>
	loadMessageSecret?(chatId: string, messageId: string): Promise<Uint8Array | undefined>
	removeMessageSecret?(chatId: string, messageId: string): Promise<void>
	/**
	 * Optional ids-only enumeration per key type (HB-795
	 * addendum 93): the ids of every stored record of one type,
	 * without loading record bodies — the contract mass
	 * operations (a cleared chat's secret purge, migration
	 * emptiness proofs) build on. Numeric id types answer
	 * canonical decimal strings; 'message-secret' answers
	 * `<chatId>:<messageId>`; 'sender-key' answers CURRENT
	 * sender-key state keys only and 'sender-key-previous'
	 * the retained fallback slots — the two prefixes are
	 * disambiguated so a current-slot enumeration never
	 * sweeps fallback chains into a mass operation.
	 */
	listIds?(type: SignalStoreKeyType): Promise<string[]>
}

/** Key types the ids-only enumeration (HB-795 addendum 93) names. */
export type SignalStoreKeyType =
	| 'pre-key'
	| 'signed-pre-key'
	| 'session'
	| 'peer-identity'
	| 'sender-key'
	| 'sender-key-previous'
	| 'message-secret'

/**
 * Save-boundary consistency guard for sender-key states (HB-625
 * addendum 12), shared by both bundled SignalStore implementations.
 * Shape guards alone let a host save a state the provider then
 * refuses on every load (`signal/corrupt-sender-key-state`): a
 * skipped entry at or ahead of the chain iteration (a replay hole),
 * a distribution snapshot that is garbage, belongs to another
 * chain, leads this state, or is not its ancestor within one
 * chain-jump budget, and a signing private key that is not the
 * pair of the signing public key. This mirrors the provider's load
 * guard exactly, so a state accepted here is a state a load will
 * accept. Callers shape-validate first (exact lengths, ranges,
 * duplicate skipped iterations, the distribution size cap); this
 * guard assumes those shapes and reports through the caller's own
 * structured error via `fail`.
 */
export const assertSenderKeyStateConsistent = (
	state: SenderKeyState,
	fail: (reason: string) => never
): void => {
	assertFailCallbackNotDefinitive(fail)
	// fix2330 (HB-695 addendum 24): the state record, its
	// chainKey and signingPrivateKey bytes, and the
	// skippedMessageKeys array are judged here at the save
	// boundary — lawful material beside a definitive field
	// is a state declared failed, refused through the
	// caller's fail verdict where an error-only record used
	// to escape as a raw TypeError.
	if (hasDefinitiveRefusalFields(state)) {
		fail('sender-key state carries a definitive refusal')
	}
	if (hasDefinitiveRefusalFields(state.chainKey)) {
		fail('chainKey carries a definitive refusal')
	}
	if (state.signingPrivateKey !== undefined && hasDefinitiveRefusalFields(state.signingPrivateKey)) {
		fail('signingPrivateKey carries a definitive refusal')
	}
	if (hasDefinitiveRefusalFields(state.skippedMessageKeys)) {
		fail('skippedMessageKeys carries a definitive refusal')
	}
	// fix2383 (HB-695 addendum 25): the nested arms fix2330
	// left unjudged — signingPublicKey and distributionMessage
	// bytes beside a definitive field were accepted here (the
	// public key only failed incidentally when a private half
	// forced the pair proof), as were a definitive skipped
	// entry and its messageKey bytes.
	if (hasDefinitiveRefusalFields(state.signingPublicKey)) {
		fail('signingPublicKey carries a definitive refusal')
	}
	if (state.distributionMessage !== undefined && hasDefinitiveRefusalFields(state.distributionMessage)) {
		fail('distributionMessage carries a definitive refusal')
	}
	// fix2384 (HB-627 addendum 42): a definitive evicted-ranges
	// array or entry is judged here by name — it previously
	// failed only as a watermark-coherence mismatch, so the
	// replay-vs-evicted classification rested on ranges the
	// record itself declared failed to read.
	if (
		state.skippedEvictedRanges !== undefined &&
		(hasDefinitiveRefusalFields(state.skippedEvictedRanges) ||
			(Array.isArray(state.skippedEvictedRanges) &&
				state.skippedEvictedRanges.some((range) => hasDefinitiveRefusalFields(range))))
	) {
		fail('skippedEvictedRanges carries a definitive refusal')
	}
	// HB-627 addendum 11: the list is oldest-first by
	// contract (SenderKeyState documents it, every eviction
	// takes the front). An unsorted list made shift()
	// evict the newest key while the watermark claimed the
	// older retained keys were gone — refuse the disorder
	// here, at the save boundary the load guard mirrors.
	// HB-974 addendum 59: an all-zero chain key is the
	// publicly derivable chain the provider's load guard
	// refuses — a save that accepted it landed a state no
	// load can use, exactly the divergence this mirror
	// exists to prevent.
	if (isZeroOrErasedFillBytes(state.chainKey)) {
		fail('chainKey is zero or erased-flash fill')
	}

	let previousSkippedIteration = -1
	for (const entry of state.skippedMessageKeys) {
		// fix2383 (HB-695 addendum 25): the entry record and
		// its messageKey bytes are judged before the fill
		// verdict below can answer for them.
		if (hasDefinitiveRefusalFields(entry) || hasDefinitiveRefusalFields(entry.messageKey)) {
			fail('a skipped message key entry carries a definitive refusal')
		}
		// HB-974 addendum 66: a skipped slot IS the message
		// key — an all-zero slot decrypts under keys derived
		// from a public constant, so a forged body with a
		// publicly computable MAC is accepted as genuine.
		if (isZeroOrErasedFillBytes(entry.messageKey)) {
			fail('a skipped message key is zero or erased-flash fill')
		}
		if (entry.iteration >= state.iteration) {
			fail('a skipped message key entry is not behind the chain iteration')
		}
		if (entry.iteration <= previousSkippedIteration) {
			fail('skippedMessageKeys entries are not in ascending iteration order')
		}
		previousSkippedIteration = entry.iteration
	}

	// HB-627 addendum 8: the eviction watermark only ever names
	// iterations the chain has already passed — a watermark at or
	// ahead of the chain iteration would reclassify live-chain
	// messages as evicted.
	if (state.skippedEvictedThrough !== undefined && state.skippedEvictedThrough >= state.iteration) {
		fail('the skipped-key eviction watermark is not behind the chain iteration')
	}

	// HB-627 addendum 18: the watermark only ever advances over
	// iterations evicted UNUSED, so it always sits behind the
	// oldest retained skipped entry (the addendum 8 contract).
	// A watermark at or past a retained entry claims that
	// entry's key was evicted while the state still holds it —
	// the decrypt classification then answers no-sender-key for
	// a redelivery whose key is right here, drawing a
	// redistribution instead of the replay ack. The entries
	// were just proven ascending above, so the first one is
	// the oldest retained.
	const oldestSkipped = state.skippedMessageKeys[0]
	if (
		state.skippedEvictedThrough !== undefined &&
		oldestSkipped !== undefined &&
		state.skippedEvictedThrough >= oldestSkipped.iteration
	) {
		fail('the skipped-key eviction watermark is not behind the oldest retained skipped entry')
	}

	// HB-627 addendum 19: the evicted ranges cohere like
	// the watermark — behind the chain, sorted and
	// disjoint, and never covering a retained slot (a
	// range over a held key would answer no-sender-key
	// for a redelivery whose key is right here).
	if (state.skippedEvictedRanges !== undefined) {
		// HB-982 addendum 155: count while iterating — a
		// hostile array whose length claims a handful
		// while its iterator yields 200.000 ranges walked
		// whole behind the length check. The cap binds
		// the pulls, not the claimed length.
		let examinedRanges = 0
		let previousThrough = -1
		for (const range of state.skippedEvictedRanges) {
			examinedRanges += 1
			if (examinedRanges > MAX_EVICTED_RANGES) {
				fail('the skipped-key eviction ranges exceed the written cap')
			}

			if (range.from > range.through || range.through >= state.iteration || range.from <= previousThrough) {
				fail('the skipped-key eviction ranges are not sorted behind the chain iteration')
			}

			previousThrough = range.through
		}

		for (const entry of state.skippedMessageKeys) {
			if (evictedRangesContain(state.skippedEvictedRanges, entry.iteration)) {
				fail('a skipped-key eviction range covers a retained skipped entry')
			}
		}

		// HB-627 addendum 26: the watermark and the ranges
		// must tell the same eviction story — classification
		// reads the ranges, so a watermark naming evictions
		// the ranges do not (or empty ranges under one)
		// answers replayed-message for iterations that were
		// genuinely shed, and evicted for consumed ones.
		if (!senderEvictionCoherent(state.skippedEvictedRanges, state.skippedEvictedThrough, oldestSkipped?.iteration)) {
			fail('the skipped-key eviction watermark does not cohere with its evicted ranges')
		}
	}

	const distribution = state.distributionMessage
	if (distribution !== undefined) {
		let parsed: unknown
		try {
			parsed = JSON.parse(new TextDecoder().decode(distribution))
		} catch {
			fail('distributionMessage is not a valid distribution envelope')
		}

		const record = parsed as Record<string, unknown> | null
		if (!record || typeof record !== 'object' || Array.isArray(record) || record['v'] !== 1) {
			fail('distributionMessage is not a valid distribution envelope')
		}

		const snapshot = record as Record<string, unknown>
		// HB-982 addendum 148: the snapshot envelope's field
		// set is closed, mirroring the distribution parser —
		// an unknown field saved here would be a snapshot
		// the provider's load guard refuses.
		for (const snapshotKey of Object.keys(snapshot)) {
			if (
				snapshotKey !== 'v' &&
				snapshotKey !== 'keyId' &&
				snapshotKey !== 'iteration' &&
				snapshotKey !== 'chainKey' &&
				snapshotKey !== 'signingPublicKey'
			) {
				fail('distributionMessage is not a valid distribution envelope')
			}
		}
		const snapshotKeyId = snapshot['keyId']
		const snapshotIteration = snapshot['iteration']
		if (
			typeof snapshotKeyId !== 'number' ||
			!Number.isInteger(snapshotKeyId) ||
			snapshotKeyId < 0 ||
			snapshotKeyId > 0xffffffff ||
			typeof snapshotIteration !== 'number' ||
			!Number.isInteger(snapshotIteration) ||
			snapshotIteration < 0 ||
			snapshotIteration > 0x7ffffffe
		) {
			fail('distributionMessage is not a valid distribution envelope')
		}

		const decodeField = (value: unknown, exactLength: number, publicKey: boolean): Uint8Array => {
			if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
				fail('distributionMessage is not a valid distribution envelope')
			}

			const bytes = new Uint8Array(Buffer.from(value as string, 'base64'))
			// HB-636 addendum 28: canonical encoding at the
			// save boundary too — a padding-bit variant of
			// the chain key decoded to the same bytes and
			// was stored, giving one snapshot two spellings.
			if (Buffer.from(bytes).toString('base64') !== value) {
				fail('distributionMessage is not a valid distribution envelope')
			}
			// HB-974 addendum 16: the all-zero point is not a
			// signing public key, here as at every other
			// public-key boundary. HB-609 addendum 75: neither
			// is any other small-order point.
			if (
				bytes.byteLength !== exactLength ||
				(publicKey && bytes[0] !== 0x05) ||
				(publicKey && bytes.subarray(1).every((byte) => byte === 0)) ||
				(publicKey && isLowOrderCurvePoint(bytes.subarray(1))) ||
				// HB-609 addendum 91: a non-canonical spelling
				// (u >= p) is the same point to the engine but a
				// different byte string to every compare —
				// refuse it like the small-order points above.
				(publicKey && !isCanonicalCurvePoint(bytes.subarray(1)))
			) {
				fail('distributionMessage is not a valid distribution envelope')
			}

			return bytes
		}
		const snapshotChainKey = decodeField(snapshot['chainKey'], 32, false)
		// HB-974 addendum 59: the snapshot's chain key takes
		// the same refusal as the state's — the distribution
		// parser refuses an all-zero chain key, so a snapshot
		// carrying one is not a distribution a peer accepts.
		if (isZeroOrErasedFillBytes(snapshotChainKey)) {
			fail('distributionMessage chainKey is zero or erased-flash fill')
		}
		const snapshotSigningKey = decodeField(snapshot['signingPublicKey'], 33, true)
		if (
			snapshotKeyId !== state.keyId ||
			!snapshotSigningKey.every((byte, index) => byte === state.signingPublicKey[index])
		) {
			fail('distributionMessage does not belong to this sender-key state')
		}

		if ((snapshotIteration as number) > state.iteration) {
			fail('distributionMessage iteration is ahead of this sender-key state')
		}

		// Ancestry within one chain-jump budget (the provider's
		// MAX_CHAIN_JUMP), the same recorded residue past it: a
		// larger lag is accepted unverified rather than letting a
		// stored iteration turn the guard into the resource sink.
		const lag = state.iteration - (snapshotIteration as number)
		if (lag <= 1_000) {
			let stepped: Uint8Array = snapshotChainKey
			for (let step = 0; step < lag; step += 1) {
				stepped = engine.crypto.calculateMAC(Buffer.from(stepped), Buffer.from([0x02]))
			}

			if (!stepped.every((byte, index) => byte === state.chainKey[index])) {
				fail('distributionMessage chainKey is not an ancestor of this sender-key state')
			}
		}
	}

	if (state.signingPrivateKey !== undefined) {
		// HB-974 addendum 67: a zero (or clamp-twin) signing
		// private key passes the pair probe below under its
		// publicly derivable public key — anyone could forge
		// this chain's group messages. Refuse it before the
		// probe, like every other private-key boundary.
		if (isPubliclyDerivablePrivateKey(state.signingPrivateKey)) {
			fail('signingPrivateKey is publicly derivable')
		}

		let pairWhole = false
		try {
			// Same derivation proof as isKeyPairConsistent
			// below: the sender signing pair is the same
			// X25519/XEdDSA pair relation, proved by one
			// native agreement instead of a JS sign + verify.
			pairWhole = pairDerivesPublicKey(state.signingPublicKey, state.signingPrivateKey)
		} catch {
			pairWhole = false
		}

		if (!pairWhole) {
			fail('signingPrivateKey is not the pair of signingPublicKey')
		}
	}
}

/**
 * Save-boundary pair-consistency guard for identity/pre-key
 * records (HB-625 addendum 15), shared by both bundled
 * SignalStore implementations like the sender-key guard above.
 * Shape guards alone let a host save public A with private B:
 * the slot overwrote a healthy record and the provider then
 * refused it on every load (`signal/corrupt-identity`) with no
 * in-API recovery. Prove the pair by deriving the public
 * half from the private half (pairDerivesPublicKey; the
 * HB-936 probe shape proved the same relation by sign +
 * verify). Callers shape-validate first; this guard assumes
 * well-formed bytes and reports through the caller's
 * structured error.
 */
// The proof is a pure function of the two byte strings.
// Records cross the boundary repeatedly — mint saves each
// key once, every load re-proves it — so verdicts are
// memoised by content hash in a bounded map: a repeated
// proof of the same bytes is a hash lookup, never a second
// derivation. The cache holds
// verdicts only, keyed by SHA-256 of the pair, so no key
// material is retained beyond the hash.
const PAIR_VERDICT_CACHE_MAX = 8192
const pairVerdictCache = new Map<string, boolean>()

export const isKeyPairConsistent = (publicKey: Uint8Array, privateKey: Uint8Array): boolean => {
	// fix2328 (HB-625 addendum 34): definitive bytes on either
	// half are an inconsistent pair, judged before the
	// memoised verdict below can answer for the same bytes.
	if (hasDefinitiveRefusalFields(publicKey) || hasDefinitiveRefusalFields(privateKey)) {
		return false
	}
	// HB-974 addendum 67: the pair proof below cannot tell a
	// genuine pair from the zero private key paired with its
	// publicly derivable public key — the clamp makes the
	// proof verify for a scalar anyone can compute. A
	// publicly derivable private is inconsistent by
	// definition, whatever public key it is paired with.
	if (isPubliclyDerivablePrivateKey(privateKey)) {
		return false
	}

	// HB-625 addendum 20: the cache key frames both lengths. The
	// bare concatenation let a re-split pair (pub[0..32],
	// pub[32]||priv) inherit the genuine 33/32 pair's cached
	// verdict although a fresh proof of that split fails — the
	// byte stream is identical, the pair is not. Measuring is
	// guarded like the proof below: an unmeasurable view is an
	// inconsistent pair, never a raw throw.
	let cacheKey: string
	try {
		const frame = (bytes: Uint8Array): Buffer => {
			const length = Buffer.alloc(4)
			length.writeUInt32BE(intrinsicByteLength(bytes), 0)
			return length
		}

		cacheKey = createHash('sha256')
			.update(frame(publicKey))
			.update(publicKey)
			.update(frame(privateKey))
			.update(privateKey)
			.digest('hex')
	} catch {
		return false
	}
	const cached = pairVerdictCache.get(cacheKey)
	if (cached !== undefined) {
		return cached
	}

	let pairWhole = false
	try {
		// Batch 3.0.29 regression repair: the proof derives
		// the public half from the private half with one
		// native X25519 agreement against the base point and
		// compares u-coordinates, instead of a JS sign +
		// verify pair. The verdicts are the same pair
		// relation — the engine's signing scalar is the
		// clamped private key itself, so a pair verifies
		// exactly when the derived u matches (bit 255 is
		// masked on both sides, as X25519 decode masks it;
		// canonical spelling stays the separate
		// isCanonicalCurvePoint refusal) — at a fraction of
		// the cost. The sign + verify proof ran on every
		// bootstrap mint save (identity, signed pre-key, 30
		// one-time pre-keys), and under CPU contention its
		// wall time alone pushed the identity bootstrap past
		// the operation bound, so healthy verdicts
		// (corrupt-signed-pre-key, store-failed) were
		// swallowed by signal/lock-timeout (HB-799/HB-800,
		// HB-702 addendum 4 regressions).
		pairWhole = pairDerivesPublicKey(publicKey, privateKey)
	} catch {
		pairWhole = false
	}

	if (pairVerdictCache.size >= PAIR_VERDICT_CACHE_MAX) {
		const oldest = pairVerdictCache.keys().next().value
		if (oldest !== undefined) {
			pairVerdictCache.delete(oldest)
		}
	}

	pairVerdictCache.set(cacheKey, pairWhole)
	return pairWhole
}

export const assertKeyPairConsistent = (
	publicKey: Uint8Array,
	privateKey: Uint8Array,
	fail: (reason: string) => never,
	what: string
): void => {
	assertFailCallbackNotDefinitive(fail)
	if (!isKeyPairConsistent(publicKey, privateKey)) {
		fail(`${what} private key is not the pair of its public key`)
	}
}

/**
 * Save-boundary signature guard for signed pre-keys (HB-625
 * addendum 15): when the store already holds an identity, a
 * signed pre-key whose signature does not verify against that
 * identity is refused at save instead of poisoning the slot
 * the provider refuses on every load. With no identity stored
 * yet there is nothing to verify against, so the signature is
 * left to the provider's load guard.
 */
export const assertSignedPreKeySignatureConsistent = (
	publicKey: Uint8Array,
	signature: Uint8Array,
	identityPublicKey: Uint8Array | undefined,
	fail: (reason: string) => never
): void => {
	assertFailCallbackNotDefinitive(fail)
	// fix2329 (HB-625 addendum 35): definitive bytes on any
	// arm fail here, before the no-identity early return —
	// material declared failed is not left for a later load
	// guard to refuse.
	if (
		hasDefinitiveRefusalFields(publicKey) ||
		hasDefinitiveRefusalFields(signature) ||
		(identityPublicKey !== undefined && hasDefinitiveRefusalFields(identityPublicKey))
	) {
		fail('signed pre-key material carries a definitive refusal')
	}
	if (identityPublicKey === undefined) {
		return
	}

	let valid = false
	try {
		valid = engine.curve.verifySignature(Buffer.from(identityPublicKey), Buffer.from(publicKey), Buffer.from(signature))
	} catch {
		valid = false
	}

	if (!valid) {
		fail('signed pre-key signature does not verify against the stored identity key')
	}
}

/**
 * Save-boundary deep-shape guard for serialised 1:1 session
 * records (HB-625 addendum 19), shared by both bundled
 * SignalStore implementations. The addendum 17 guard checked
 * only the coarse envelope (a JSON object holding a non-empty
 * `_sessions` map of objects), so a record whose inner shape
 * the provider's load guard refuses as `signal/corrupt-session`
 * — an entry with no indexInfo, more than 128 entries, a
 * `closed: 0` stamp, a fractional chain counter, a baseKey
 * that does not match its map key, an inconsistent ephemeral
 * pair — was accepted at save and overwrote a healthy session,
 * surfacing only later as a corrupt-session (or no-session)
 * failure at encrypt time. This guard deserialises the parsed
 * record and mirrors the load guard's checks exactly, so a
 * record accepted here is a record a load will accept. The
 * caller parses the JSON text and shape-checks the envelope
 * first; verdicts report through the caller's own structured
 * error via `fail`.
 */
export const assertSerializedSessionConsistent = (
	parsed: unknown,
	fail: (reason: string) => never
): void => {
	assertFailCallbackNotDefinitive(fail)
	const isRecord = (value: unknown): value is Record<string, unknown> =>
		typeof value === 'object' && value !== null && !Array.isArray(value)
	const rec = (value: unknown, reason: string): Record<string, unknown> => {
		if (!isRecord(value)) fail(reason)
		return value as Record<string, unknown>
	}
	const measure = (value: unknown): number => {
		if (!(value instanceof Uint8Array)) return -1
		try {
			return intrinsicByteLength(value)
		} catch {
			return -1
		}
	}
	// HB-636 addendum 35: this predicate mirrors the load
	// guard's, low-order refusal included — shape alone let
	// a small-order record save cleanly and then fail every
	// load as corrupt-session. The intrinsic copy keeps the
	// judged bytes the measured bytes (HB-1004 add. 271).
	const isPublicKey = (value: unknown): value is Uint8Array => {
		if (measure(value) !== 33) return false
		const bytes = new Uint8Array(value as Uint8Array)
		if (bytes[0] !== 0x05) return false
		let nonZero = false
		for (let index = 1; index < 33; index += 1) {
			if (bytes[index] !== 0) {
				nonZero = true
				break
			}
		}
		if (!nonZero) return false
		// HB-609 addendum 91: mirror the load guard's canonical
		// domain too — a u >= p spelling saved cleanly here and
		// then pinned a byte string no canonical peer key can
		// ever match.
		return isCanonicalCurvePoint(bytes.subarray(1, 33)) && !isLowOrderCurvePoint(bytes.subarray(1, 33))
	}
	const isIntegerInRange = (value: unknown, min: number, max: number): value is number =>
		typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
	const isWireCounter = (value: unknown): value is number =>
		typeof value === 'number' && Number.isInteger(value) && value >= -1 && value <= 0xffffffff

	const envelope = rec(parsed, 'a session record must be a serialized session object')
	// HB-1015 addendum 37: the envelope key set is closed
	// ({_sessions, version}) at every boundary that reads
	// session text through this guard — the auth-state
	// adapter already refused a foreign envelope key at
	// save and load, while this guard (the memory store's
	// save verdict and the migration pre-validation) let
	// the same text pass, so one record was corrupt or
	// healthy depending on the backend.
	for (const envelopeKey of Object.keys(envelope)) {
		if (envelopeKey !== '_sessions' && envelopeKey !== 'version') {
			fail('a session record carries an unknown envelope key')
		}
	}
	const envelopeSessions = rec(envelope['_sessions'], 'a session record must hold a non-empty _sessions map of session records')
	if (Object.keys(envelopeSessions).length === 0 || Object.keys(envelopeSessions).length > 128) {
		fail('a session record must hold between 1 and 128 session entries')
	}
	// fix2332 (HB-1015 addendum 136): each entry record is
	// judged on the parsed map, before deserialisation drops
	// the foreign field — a lawful entry beside a definitive
	// field is a session declared failed, like the envelope
	// and the map itself already were.
	for (const entryValue of Object.values(envelopeSessions)) {
		if (hasDefinitiveRefusalFields(entryValue)) {
			fail('a session entry carries a definitive refusal')
		}
		// fix2385 (HB-1015 addendum 137): the nested records
		// fix2332 left unjudged — indexInfo, currentRatchet,
		// its ephemeralKeyPair, pendingPreKey, each chain
		// entry and its chainKey record — are judged on the
		// parsed map too, before deserialisation drops the
		// foreign field and the record saves as lawful. An
		// unreadable nested shape keeps the deserialisation
		// verdict below, not a definitive one.
		let nestedDefinitive = false
		try {
			if (isRecord(entryValue)) {
				const ratchet = entryValue['currentRatchet']
				const indexInfo = entryValue['indexInfo']
				const pendingPreKey = entryValue['pendingPreKey']
				const ephemeral = isRecord(ratchet) ? ratchet['ephemeralKeyPair'] : undefined
				const nested: unknown[] = [
					indexInfo,
					ratchet,
					ephemeral,
					pendingPreKey,
					// fix2454 (HB-1015 addendum 144) / fix2455
					// (addendum 145): the byte fields in Buffer
					// form are judged beside their records —
					// identity bytes (indexInfo.baseKey,
					// indexInfo.remoteIdentityKey,
					// pendingPreKey.baseKey,
					// currentRatchet.lastRemoteEphemeralKey) and
					// ratchet bytes (currentRatchet.rootKey,
					// ephemeralKeyPair.pubKey/privKey, each
					// chainKey.key below) carrying a definitive
					// field passed consistency, because
					// deserialisation copies the bytes and drops
					// the foreign field. A base64 spelling
					// carries no field and stays lawful.
					isRecord(indexInfo) ? indexInfo['baseKey'] : undefined,
					isRecord(indexInfo) ? indexInfo['remoteIdentityKey'] : undefined,
					isRecord(pendingPreKey) ? pendingPreKey['baseKey'] : undefined,
					isRecord(ratchet) ? ratchet['lastRemoteEphemeralKey'] : undefined,
					isRecord(ratchet) ? ratchet['rootKey'] : undefined,
					isRecord(ephemeral) ? ephemeral['pubKey'] : undefined,
					isRecord(ephemeral) ? ephemeral['privKey'] : undefined
				]
				const chains = entryValue['_chains']
				if (isRecord(chains)) {
					for (const chain of Object.values(chains)) {
						nested.push(chain)
						if (isRecord(chain)) {
							nested.push(chain['chainKey'])
							if (isRecord(chain['chainKey'])) nested.push(chain['chainKey']['key'])
						}
					}
				}
				nestedDefinitive = nested.some((value) => hasDefinitiveRefusalFields(value))
			}
		} catch {
			fail('a session record is not a usable session record')
		}
		if (nestedDefinitive) {
			fail('a nested session record carries a definitive refusal')
		}
	}

	let record: ReturnType<typeof engine.SessionRecord.deserialize>
	try {
		record = engine.SessionRecord.deserialize(parsed)
	} catch {
		fail('a session record is not a usable session record')
	}
	if (!record || typeof record !== 'object' || typeof record.serialize !== 'function') {
		fail('a session record is not a usable session record')
	}

	const sessions = rec((record as unknown as { sessions?: unknown }).sessions, 'a session record session map is missing')
	if (Object.keys(sessions).length === 0 || Object.keys(sessions).length > 128) {
		fail('a session record must hold between 1 and 128 session entries')
	}

	let openEntries = 0
	for (const [mapKey, entryRaw] of Object.entries(sessions)) {
		const entry = rec(entryRaw, 'a session entry is not an object')
		// HB-636 addendum 33: the domain is the load guard's
		// [1, 0x3fff] — 0 is the no-pre-key sentinel, never a
		// registration id an entry can carry, and accepting it
		// here stored a record every load then refused.
		// HB-636 addendum 40: an ABSENT registrationId reads
		// downstream exactly like the 0 addendum 33 refuses —
		// peerSessionInfo answers unknown forever and the
		// registration-based recovery can never fire. Presence
		// in [1, 0x3fff] is required, not merely checked when
		// present.
		if (!isIntegerInRange(entry['registrationId'], 1, 0x3fff)) {
			fail('a session entry registrationId is out of range')
		}
		const indexInfo = rec(entry['indexInfo'], 'a session entry indexInfo is missing')
		if (!isPublicKey(indexInfo['baseKey'])) fail('a session entry baseKey is not a 33-byte prefixed public key')
		const baseKey = indexInfo['baseKey'] as Uint8Array
		// HB-636 addendum 41: baseKeyType is binary — 1 (OURS,
		// we initiated) or 2 (THEIRS). The engine and the
		// decrypt pre-check both branch on `=== 1`, so an
		// out-of-domain value silently reclassifies echoes and
		// redeliveries; a pending pre-key block only ever rides
		// an entry we initiated, so it pins the type to 1.
		const baseKeyType = indexInfo['baseKeyType']
		if (baseKeyType !== 1 && baseKeyType !== 2) {
			fail('a session entry baseKeyType is not 1 (ours) or 2 (theirs)')
		}
		if (entry['pendingPreKey'] !== undefined && baseKeyType !== 1) {
			fail('a session entry with a pending pre-key is not marked as ours')
		}
		if (Buffer.from(baseKey).toString('base64') !== mapKey) {
			fail('a session entry baseKey does not match its session map key')
		}
		const closed = indexInfo['closed']
		if (typeof closed !== 'number' || !Number.isInteger(closed) || (closed !== -1 && closed <= 0)) {
			fail('a session entry closed flag is not a valid timestamp or -1')
		}
		if (!isPublicKey(indexInfo['remoteIdentityKey'])) {
			fail('a session entry remoteIdentityKey is not a 33-byte prefixed public key')
		}
		const ratchet = rec(entry['currentRatchet'], 'a session entry currentRatchet is missing')
		if (measure(ratchet['rootKey']) !== 32) {
			fail('a session entry rootKey is not 32 bytes')
		}

		// HB-974 addendum 57: mirror the load guard — an
		// all-zero root key accepted here would be a
		// record every load then refuses.
		if (isZeroOrErasedFillBytes(ratchet['rootKey'] as Uint8Array)) {
			fail('a session entry rootKey is zero or erased-flash fill')
		}
		const ephemeral = rec(ratchet['ephemeralKeyPair'], 'a session entry ephemeralKeyPair is missing')
		if (!isPublicKey(ephemeral['pubKey'])) fail('a session entry ephemeral pubKey is not a 33-byte prefixed public key')
		if (measure(ephemeral['privKey']) !== 32) {
			fail('a session entry ephemeral privKey is not 32 bytes')
		}
		if (!isKeyPairConsistent(ephemeral['pubKey'] as Uint8Array, ephemeral['privKey'] as Uint8Array)) {
			fail('a session entry ephemeral privKey is not the pair of its pubKey')
		}
		if (!isWireCounter(ratchet['previousCounter'])) fail('a session entry previousCounter is out of range')
		const pendingPreKey = entry['pendingPreKey']
		if (pendingPreKey !== undefined) {
			const pending = rec(pendingPreKey, 'a session entry pendingPreKey is not an object')
			if (!isPublicKey(pending['baseKey'])) {
				fail('a session entry pendingPreKey baseKey is not a 33-byte prefixed public key')
			}
			if (!Buffer.from(pending['baseKey'] as Uint8Array).equals(Buffer.from(baseKey))) {
				fail('a session entry pendingPreKey baseKey does not match the entry baseKey')
			}
			if (!isIntegerInRange(pending['signedKeyId'], 1, 0x7fffffff)) {
				fail('a session entry pendingPreKey signedKeyId is out of range')
			}
			if (pending['preKeyId'] !== undefined && !isIntegerInRange(pending['preKeyId'], 1, 0x7fffffff)) {
				fail('a session entry pendingPreKey preKeyId is out of range')
			}
		}
		const chains = rec(entry['_chains'], 'a session entry chain map is missing')
		if (Object.keys(chains).length > 256) {
			fail('a session entry holds too many chains')
		}
		if (closed === -1 && Object.keys(chains).length === 0) {
			fail('an open session entry holds no chains')
		}
		const ownPubKey = ephemeral['pubKey'] as Uint8Array
		const lastRemote = ratchet['lastRemoteEphemeralKey']
		let hasSendingChain = false
		let hasAnySendingChain = false
		let sendingChainKeyedByEphemeral = false
		// HB-636 addenda 38/39: the current receiving chain
		// (keyed by lastRemoteEphemeralKey) must exist and
		// hold key material — the load guard's verdict,
		// mirrored here so a record this save accepts is a
		// record a load accepts. The one honest absence is
		// an outgoing session awaiting its first reply,
		// which names the peer's signed pre-key as
		// lastRemoteEphemeralKey and always carries
		// pendingPreKey (validated above). Open entries
		// only, like the load guard: archived entries
		// legitimately hold key-deleted chains.
		let hasCurrentReceivingChain = false
		let currentReceivingChainHasMaterial = false
		for (const [chainKeyText, chainRaw] of Object.entries(chains)) {
			const chain = rec(chainRaw, 'a chain entry is not an object')
			const chainType = chain['chainType']
			if (chainType !== 1 && chainType !== 2) fail('a chain type is not 1 (sending) or 2 (receiving)')
			const chainKeyBytes = Buffer.from(chainKeyText, 'base64')
			if (!isPublicKey(chainKeyBytes)) fail('a chain key is not a 33-byte prefixed public key')
			if (chainKeyBytes.toString('base64') !== chainKeyText) {
				fail('a chain key is not the canonical base64 encoding of its public key')
			}
			if (chainKeyBytes.equals(Buffer.from(ownPubKey)) && chainType !== 1) {
				fail('the chain keyed by our ephemeral key is not marked as a sending chain')
			}
			if (measure(lastRemote) === 33 && chainKeyBytes.equals(Buffer.from(lastRemote as Uint8Array)) && chainType !== 2) {
				fail('the chain keyed by the last remote ephemeral key is not marked as a receiving chain')
			}
			const chainKey = rec(chain['chainKey'], 'a chain key record is missing')
			if (!isWireCounter(chainKey['counter'])) fail('a chain counter is out of range')
			// HB-636 addendum 37: a sending counter parked at
			// the wire ceiling can never advance — the next
			// encrypt would persist 2^32 and die as
			// invalid-record with no recovery verdict. The
			// load guard calls it corrupt-session; refuse it
			// here too, on the open entry that encrypts.
			if (chainType === 1 && closed === -1 && (chainKey['counter'] as number) >= 0xffffffff) {
				fail('a sending chain counter is at the wire ceiling')
			}
			const keyMaterial = chainKey['key']
			if (measure(lastRemote) === 33 && chainKeyBytes.equals(Buffer.from(lastRemote as Uint8Array))) {
				hasCurrentReceivingChain = true
				currentReceivingChainHasMaterial = measure(keyMaterial) === 32
			}
			if (keyMaterial !== undefined && keyMaterial !== null && keyMaterial !== false) {
				if (measure(keyMaterial) !== 32) {
					fail('a chain key is not 32 bytes')
				}

				// HB-974 addendum 57: zeroed chain key
				// material is refused at save, mirroring
				// the load guard's corrupt-session.
				if (isZeroOrErasedFillBytes(keyMaterial as Uint8Array)) {
					fail('a chain key is zero or erased-flash fill')
				}
			}
			if (chainType === 1) {
				hasAnySendingChain = true
				if (chainKeyBytes.equals(Buffer.from(ownPubKey))) {
					sendingChainKeyedByEphemeral = true
				}
			}
			if (
				chainType === 1 &&
				chainKeyBytes.equals(Buffer.from(ownPubKey)) &&
				measure(keyMaterial) === 32
			) {
				hasSendingChain = true
			}
			const messageKeys = rec(chain['messageKeys'], 'a chain message key map is missing')
			if (Object.keys(messageKeys).length > 2_000) {
				fail('a chain holds too many skipped message keys')
			}
			const chainCounter = chainKey['counter'] as number
			const chainHasMaterial = keyMaterial !== undefined && keyMaterial !== null && keyMaterial !== false
			for (const [slot, messageKey] of Object.entries(messageKeys)) {
				// HB-636 addendum 33: the bound is the load
				// guard's strict one — a slot AT the chain
				// counter resurrects a consumed key, and
				// accepting it here stored a record every
				// load then refused.
				// HB-982 addendum 157: the load guard's one
				// honest exception binds here too — a
				// material-less receiving chain closed by a
				// ratchet step holds the buffered key for
				// exactly its counter; refusing it rejected
				// the record the step produced.
				if (
					!/^(0|[1-9]\d*)$/.test(slot) ||
					Number(slot) > chainCounter ||
					(Number(slot) === chainCounter && !(chainType === 2 && !chainHasMaterial))
				) {
					fail('a stored message key slot is not a canonical counter within the chain')
				}
				if (measure(messageKey) !== 32) {
					fail('a stored message key is not 32 bytes')
				}
				// HB-974 addendum 66: the slot is the message
				// key itself — an all-zero slot is a publicly
				// derivable key, refused here like the zero
				// chain material above.
				if (isZeroOrErasedFillBytes(messageKey as Uint8Array)) {
					fail('a stored message key is zero or erased-flash fill')
				}
			}
		}
		if (hasAnySendingChain && !sendingChainKeyedByEphemeral) {
			fail('a session entry sending chain is not keyed by its ephemeral key')
		}
		if (lastRemote !== undefined && lastRemote !== null) {
			if (!isPublicKey(lastRemote)) {
				fail('a session entry lastRemoteEphemeralKey is not a 33-byte prefixed public key')
			}
			if (closed === -1 && !hasCurrentReceivingChain && pendingPreKey === undefined) {
				fail('a session entry holds no receiving chain for its last remote ephemeral key')
			}
			if (closed === -1 && hasCurrentReceivingChain && !currentReceivingChainHasMaterial) {
				fail('the current receiving chain holds no key material')
			}
		}
		if (closed === -1) {
			openEntries += 1
			if (!hasSendingChain) {
				fail('an open session entry holds no sending chain with key material')
			}
		}
	}
	// HB-636 addendum 24: zero open entries is the legitimate
	// archived state (every entry closed at an integer stamp,
	// validated per entry above) — decrypt still speaks for
	// it, and the encrypt pre-check names it no-session
	// before this guard. More than one open entry stays
	// corrupt: the engine encrypts through exactly one.
	if (openEntries > 1) {
		fail('a session record must hold at most one open entry')
	}
}
