// View-once download (D-1487-K) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry K, written before this
// code; sourced from the recorded surface description):
// - downloadViewOnce(msg) returns { type, data, caption };
// - it works on the view-once message itself or on a reply to it;
// - it gives a clear error when the media key is gone.
//
// The download itself rides the tree's existing media surface
// (MediaService.downloadMedia) through an injected port — this
// module adds only the view-once extraction and validation:
// - the target is a stored message (the message itself, or the
//   quoted message the caller resolved from a reply);
// - the message must be marked view-once, either on its stored
//   envelope or on its media content, or the call is refused with
//   'runtime/not-view-once';
// - its media content must carry a mediaKey, or the call fails with
//   the recorded clear error 'runtime/view-once-key-missing';
// - its media content must carry a url or a directPath locator.
// - a marked message whose media slot is malformed (or absent)
//   fails with 'runtime/view-once-no-media', not
//   'runtime/not-view-once' (HB-632 add. 1): the message IS
//   view-once, it is the media that is missing.

import { KernelError } from '../kernel/errors.js'
import type { DownloadRequest, MediaType } from './media.js'
import type { StoredMessage } from './messages.js'
import { parseMessageProto, unwrapMessageRecord } from './message-proto.js'
import type { ImageInput, VideoInput, ViewOnceVersion } from './message-proto.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`runtime/${code}`, message, context)
}

/** Download port: the caller wires MediaService.downloadMedia. */
export type ViewOnceDownloadPort = (request: DownloadRequest) => Promise<Uint8Array>

export interface ViewOnceDownloadResult {
	type: 'image' | 'video'
	data: Uint8Array
	caption?: string
}

type ViewOnceMedia = { kind: 'image'; media: ImageInput } | { kind: 'video'; media: VideoInput }

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

const mediaOf = (message: StoredMessage): ViewOnceMedia | undefined => {
	const content = message.content as Record<string, unknown>
	if (!isRecord(content)) {
		return undefined
	}

	// A content key whose value is not a usable record (undefined,
	// null, a primitive) is malformed peer/host data: skip it instead
	// of dereferencing it into a raw TypeError (HB-632 facet).
	if (isRecord(content['image'])) {
		return { kind: 'image', media: content['image'] as unknown as ImageInput }
	}

	if (isRecord(content['video'])) {
		return { kind: 'video', media: content['video'] as unknown as VideoInput }
	}

	return undefined
}

/** True when the content names a media slot at all, even a malformed one. */
const hasMediaSlot = (message: StoredMessage): boolean => {
	const content = message.content as Record<string, unknown>
	return isRecord(content) && ('image' in content || 'video' in content)
}

const VIEW_ONCE_VERSIONS: readonly ViewOnceVersion[] = ['v1', 'v2', 'v2ext']

/**
 * True when the envelope itself carries a valid view-once version.
 * The envelope counts as marked only for an actual version value:
 * any other defined value (false, null, 0, '') is a host-supplied
 * non-mark, not a view-once mark (HB-632).
 */
const isEnvelopeMarkedViewOnce = (message: StoredMessage): boolean =>
	VIEW_ONCE_VERSIONS.includes(message.viewOnce as ViewOnceVersion)

const isMarkedViewOnce = (message: StoredMessage, found: ViewOnceMedia): boolean => {
	if (isEnvelopeMarkedViewOnce(message)) {
		return true
	}

	return found.media.viewOnce === true
}

export interface ViewOnceDownloaderOptions {
	/** Recent-message store used as the credential-recovery source (D-1709-A). A default store is owned when none is injected. */
	recentMessages?: RecentMessageStore
	/**
	 * Re-fetch port for the sufficiency gate (D-1715-A): when a
	 * stored message is not sufficient, it is looked up again
	 * through this port before the recent store is consulted.
	 */
	getMessage?: (key: { chatId: string; id: string }) => Promise<StoredMessage | undefined> | StoredMessage | undefined
}

/**
 * Downloads view-once media through an injected media port. One
 * instance, no module-level state.
 */
export class ViewOnceDownloader {
	/** The recent-message store this downloader recovers credentials from (D-1709-A); owned by the instance. */
	readonly recentMessages: RecentMessageStore
	private readonly getMessage: ViewOnceDownloaderOptions['getMessage']

	constructor(
		private readonly download: ViewOnceDownloadPort,
		options: ViewOnceDownloaderOptions = {}
	) {
		if (typeof download !== 'function') {
			fail('view-once-invalid-options', 'ViewOnceDownloader requires a download port function')
		}

		if (options === null || typeof options !== 'object') {
			fail('view-once-invalid-options', 'ViewOnceDownloader options must be an object when supplied')
		}

		if (options.recentMessages !== undefined && !(options.recentMessages instanceof RecentMessageStore)) {
			fail('view-once-invalid-options', 'ViewOnceDownloader recentMessages must be a RecentMessageStore when supplied')
		}

		if (options.getMessage !== undefined && typeof options.getMessage !== 'function') {
			fail('view-once-invalid-options', 'ViewOnceDownloader getMessage must be a function when supplied')
		}

		this.recentMessages = options.recentMessages ?? new RecentMessageStore()
		this.getMessage = options.getMessage
	}

	/**
	 * Placeholder-resend recovery hook (D-1709-A addendum): a
	 * message recovered from a placeholder resend is remembered
	 * into the recent store, so a later download can recover its
	 * credentials from there. A recovered message still wrapped in
	 * a deviceSentMessage envelope is unwrapped first, at the
	 * record level, exactly as the message parser unwraps it.
	 * Returns how many messages were remembered.
	 */
	onPlaceholderResend(recovered: StoredMessage | readonly StoredMessage[]): number {
		const list = Array.isArray(recovered) ? recovered : [recovered]
		let remembered = 0
		for (const message of list) {
			let candidate = message
			if (isRecord(message) && isRecord(message.content) && 'deviceSentMessage' in message.content) {
				const unwrapped = unwrapMessageRecord(message.content)
				if (unwrapped.envelopes.includes('deviceSentMessage')) {
					candidate = { ...message, content: unwrapped.record as StoredMessage['content'] }
				}
			}

			// HB-853 add. 3: route through the usefulness guard —
			// a direct remember() let a resend copy WITHOUT usable
			// credentials evict the good copy already in the store,
			// the exact eviction the guard exists to prevent.
			this.rememberIfUseful(candidate)
			remembered += 1
		}

		return remembered
	}

	/**
	 * Download view-once media recovered from raw message-proto
	 * bytes (D-1709-A): the recovered message is remembered into
	 * the recent store and then downloaded through the normal
	 * path. Bytes that recover no view-once media fail with
	 * 'runtime/view-once-no-media'.
	 */
	async downloadViewOnceFromRaw(rawBytes: unknown, base: RawMessageBase): Promise<ViewOnceDownloadResult> {
		const recovered = extractViewOnceFromRawMessage(rawBytes, base)
		if (recovered === undefined) {
			fail('view-once-no-media', 'the raw bytes carry no view-once media to download')
		}

		// HB-853 add. 3: same guard as onPlaceholderResend — a raw
		// copy without usable credentials must not evict the good
		// copy of the same message already in the recent store.
		this.rememberIfUseful(recovered as StoredMessage)
		return this.downloadViewOnce(recovered as StoredMessage)
	}

	/**
	 * Download the media of a view-once message. Pass `quoted` (the
	 * message the given message replies to, resolved by the caller
	 * from its store) to download through a reply: when the given
	 * message itself carries no view-once media, the quoted message
	 * is tried instead.
	 */
	async downloadViewOnce(message: StoredMessage, quoted?: StoredMessage): Promise<ViewOnceDownloadResult> {
		if (!message || typeof message !== 'object' || !message.content || typeof message.content !== 'object') {
			fail('view-once-invalid-input', 'downloadViewOnce requires a stored message')
		}

		// The quoted message is validated up front with the same
		// guard as the message itself (HB-632 addendum 2): it used
		// to be checked only for `!== undefined`, so a host passing
		// `quoted: null` — the shape a failed store lookup commonly
		// returns — fell through to mediaOf(quoted), whose first
		// dereference of null.content threw a raw TypeError with no
		// code out of this public API. Any other wrong-typed quoted
		// value (a primitive, an array, a record without a content
		// object) is refused the same structured way, before the
		// direct message's early return can hide it.
		if (
			quoted !== undefined &&
			(!quoted || typeof quoted !== 'object' || Array.isArray(quoted) || !quoted.content || typeof quoted.content !== 'object')
		) {
			fail('view-once-invalid-input', 'downloadViewOnce requires the quoted message, when supplied, to be a stored message')
		}

		// Every message this surface sees is remembered into the
		// recent store (D-1709-A): it is the credential-recovery
		// source when a later copy of the same message arrives
		// with its key already gone.
		this.rememberIfUseful(message)
		if (quoted !== undefined) {
			this.rememberIfUseful(quoted)
		}

		// Sufficiency gate (D-1715-A): a stored message that is a
		// placeholder stub or carries media without usable
		// credentials is not hydrated as if whole — it is re-fetched
		// through the getMessage port when one is wired, and the
		// recent store is the fallback after that.
		// HB-909 addendum 1: a re-fetch that THROWS is recorded, not
		// propagated — the remaining branches (the quoted message,
		// the recent store) may still yield the media, and the
		// throw must not cancel them before they run. The branch
		// whose re-fetch failed continues with its original copy;
		// the recorded failure is reported only when no branch
		// yields media (below).
		let refetchFailure: unknown
		const resolveBranch = async (candidate: StoredMessage): Promise<StoredMessage> => {
			try {
				return await this.resolveSufficient(candidate)
			} catch (error) {
				if (refetchFailure === undefined) {
					refetchFailure = error
				}

				return candidate
			}
		}

		const resolvedMessage = await resolveBranch(message)

		const direct = mediaOf(resolvedMessage)
		if (direct !== undefined && isMarkedViewOnce(resolvedMessage, direct)) {
			return this.downloadMedia(resolvedMessage, direct)
		}

		// HB-909: the quoted message is resolved only once the
		// direct copy has failed to yield view-once media —
		// lazily, not eagerly alongside it. Resolving it up front
		// let a failing quoted re-fetch (an insufficient quoted
		// stub whose getMessage port throws) fail a download the
		// direct message fully satisfied, with the misleading
		// view-once-refetch-failed verdict of the fallback path
		// reported for a primary path that was never tried.
		const resolvedQuoted = quoted !== undefined ? await resolveBranch(quoted) : undefined

		if (resolvedQuoted !== undefined) {
			const quotedMedia = mediaOf(resolvedQuoted)
			if (quotedMedia !== undefined && isMarkedViewOnce(resolvedQuoted, quotedMedia)) {
				return this.downloadMedia(resolvedQuoted, quotedMedia)
			}
		}

		// Fallback `direct || fromRecent` (D-1715-A): when neither
		// the direct nor the quoted copy yields view-once media, a
		// remembered copy of either — recovered earlier with its
		// credentials intact — is tried before giving up.
		for (const candidate of [resolvedMessage, resolvedQuoted]) {
			if (candidate === undefined) {
				continue
			}

			const recent = this.recentCopy(candidate)
			if (recent !== undefined && recent !== candidate) {
				const recentMedia = mediaOf(recent)
				if (recentMedia !== undefined && isMarkedViewOnce(recent, recentMedia)) {
					return this.downloadMedia(recent, recentMedia)
				}
			}
		}

		// HB-909 addendum 1: no branch yielded media — a recorded
		// re-fetch failure is the verdict that explains why the
		// fallback chain ran on stale copies, so it is reported
		// with its original (structured) error instead of the
		// no-media / not-view-once verdicts below.
		if (refetchFailure !== undefined) {
			throw refetchFailure
		}

		// HB-632 add. 1: a message whose envelope carries a valid
		// view-once version IS view-once — when its media slot is
		// malformed (mediaOf skipped it) or absent, the failure is
		// "no media", not "not view-once". Only a message (and
		// quoted message, when supplied) with media present and
		// NOTHING marked earns not-view-once.
		const marked =
			isEnvelopeMarkedViewOnce(resolvedMessage) || (resolvedQuoted !== undefined && isEnvelopeMarkedViewOnce(resolvedQuoted))
		if (
			!marked &&
			(direct !== undefined ||
				(resolvedQuoted !== undefined && mediaOf(resolvedQuoted) !== undefined) ||
				hasMediaSlot(resolvedMessage) ||
				(resolvedQuoted !== undefined && hasMediaSlot(resolvedQuoted)))
		) {
			fail('not-view-once', 'the message (and its quoted message, when supplied) is not marked view-once')
		}

		return fail('view-once-no-media', 'the message carries no image or video media to download')
	}

	/** Remember a message unless a remembered copy already carries usable credentials this copy lacks. */
	private rememberIfUseful(message: StoredMessage): void {
		const existing = this.recentMessages.get(message.chatId, message.id)
		if (existing !== undefined && hasUsableMediaCredentials(existing) && !hasUsableMediaCredentials(message)) {
			return
		}

		this.recentMessages.remember(message)
	}

	/** The remembered copy of a message, when the store holds one. */
	private recentCopy(message: StoredMessage): StoredMessage | undefined {
		if (typeof message.chatId !== 'string' || typeof message.id !== 'string') {
			return undefined
		}

		return this.recentMessages.get(message.chatId, message.id)
	}

	/**
	 * Apply the sufficiency gate (D-1715-A) to one stored message:
	 * sufficient messages pass through untouched; an insufficient
	 * one is re-fetched through the getMessage port when wired,
	 * and the re-fetched copy wins only when it is itself a valid
	 * stored message.
	 */
	private async resolveSufficient(message: StoredMessage): Promise<StoredMessage> {
		if (this.getMessage === undefined || isSufficientStoredMessage(message)) {
			return message
		}

		let refetched: StoredMessage | undefined
		try {
			refetched = await this.getMessage({ chatId: message.chatId, id: message.id })
		} catch (error) {
			// HB-823: a structured port failure keeps its own code;
			// a raw rejection is wrapped — a port failure must not
			// escape this API without a code.
			if (error instanceof KernelError) {
				throw error
			}

			fail('view-once-refetch-failed', 'the view-once re-fetch port failed', {
				reason: error instanceof Error ? error.message : String(error)
			})
		}

		if (isRecord(refetched) && isRecord(refetched.content)) {
			this.rememberIfUseful(refetched)
			return refetched
		}

		return message
	}

	private async downloadMedia(message: StoredMessage, found: ViewOnceMedia): Promise<ViewOnceDownloadResult> {
		let media = found.media
		if (!hasUsableMediaCredentials(message)) {
			// Credential recovery (D-1709-A): before declaring the
			// download impossible, consult the recent store — a
			// remembered copy of this same message may still carry
			// the credentials this copy lost. The consult runs
			// whenever this copy's credentials are not usable as
			// they stand: HB-853 (a key that is present but not
			// exactly 32 bytes is corrupt, not usable) and HB-854
			// (the locator is gone even though the key survived)
			// both used to skip the consult and fail outright.
			const recent = this.recentCopy(message)
			if (recent !== undefined && recent !== message && hasUsableMediaCredentials(recent)) {
				const recovered = mediaOf(recent)
				if (recovered !== undefined && recovered.kind === found.kind) {
					media = recovered.media
				}
			}
		}

		if (!(media.mediaKey instanceof Uint8Array) || media.mediaKey.length !== 32) {
			// The recorded clear error: the media key is gone, so the
			// media can never be decrypted — say so, do not guess.
			// HB-853 addendum 2: the gate used to refuse only a
			// zero-length key, so a corrupt 16/33-byte key that
			// survived recovery was handed to the media port and
			// rejected across the layer boundary as
			// service/invalid-request instead of this code. The
			// predicate above already demands exactly 32 bytes;
			// the gate now demands the same.
			fail('view-once-key-missing', 'the view-once media key is gone, so this media can no longer be downloaded', {
				chatId: message.chatId,
				id: message.id
			})
		}

		// HB-853 addendum 1: an empty-string locator is no locator
		// (the predicate says the same) — it must fail here with
		// the no-locator error, not ride to the port as url: ''.
		const hasUrl = typeof media.url === 'string' && media.url.length > 0
		const hasDirectPath = typeof media.directPath === 'string' && media.directPath.length > 0
		if (!hasUrl && !hasDirectPath) {
			fail('view-once-no-locator', 'the view-once media carries neither a url nor a directPath', { chatId: message.chatId, id: message.id })
		}

		const request: DownloadRequest = {
			mediaKey: media.mediaKey as Uint8Array,
			mediaType: found.kind as MediaType,
			// HB-724: forward the recorded hashes so an unencrypted
			// view-once blob (enc hash == plain hash) can take the
			// plaintext path in the media service instead of failing
			// decryption it never needed.
			...(media.fileSha256 instanceof Uint8Array ? { fileSha256: media.fileSha256 } : {}),
			...(media.fileEncSha256 instanceof Uint8Array ? { fileEncSha256: media.fileEncSha256 } : {}),
			...(typeof media.url === 'string' && media.url.length > 0 ? { url: media.url } : {}),
			...(typeof media.directPath === 'string' && media.directPath.length > 0 ? { directPath: media.directPath } : {})
		}
		// HB-823: a structured port failure keeps its own code; a
		// raw rejection is wrapped — a port failure must not escape
		// this API without a code.
		// HB-823 add. 1: Promise.resolve(...) first — a port that
		// returns a plain value instead of a promise used to throw
		// a raw TypeError from the .catch call itself, before the
		// wrapping below could run.
		const data = await Promise.resolve(this.download(request)).catch((error: unknown): never => {
			if (error instanceof KernelError) {
				throw error
			}

			return fail('view-once-download-failed', 'the view-once download port failed', {
				reason: error instanceof Error ? error.message : String(error)
			})
		})
		if (!(data instanceof Uint8Array)) {
			fail('view-once-invalid-response', 'the download port did not return bytes')
		}

		const result: ViewOnceDownloadResult = { type: found.kind, data }
		if (typeof media.caption === 'string') {
			result.caption = media.caption
		}

		return result
	}
}

/**
 * True when a stored message's media slot carries credentials a
 * download can actually use: a full-length media key plus a url
 * or directPath locator (D-1709-A's recorded usability
 * predicate). HB-853: the key must be exactly 32 bytes — a
 * truncated/corrupt key (e.g. 16 bytes) is NOT usable: treating
 * it as usable let it evict the intact copy from the recent
 * store, pass the sufficiency gate, and suppress the credential
 * recovery, leaving the media permanently undownloadable.
 * HB-853 addendum 1: the locator half has the same shape — an
 * EMPTY-string url/directPath is a string, so it counted as
 * usable and did the same eviction/gate/recovery damage, while
 * the media inspector in this same tree already treats '' as
 * no location. A usable locator must be a non-empty string.
 * Malformed shapes are simply not usable — this is a predicate,
 * not a validator, so it never throws.
 */
export const hasUsableMediaCredentials = (message: unknown): boolean => {
	if (!isRecord(message) || !isRecord(message.content)) {
		return false
	}

	const found = mediaOf(message as unknown as StoredMessage)
	if (found === undefined) {
		return false
	}

	const media = found.media
	return (
		media.mediaKey instanceof Uint8Array &&
		media.mediaKey.length === 32 &&
		((typeof media.url === 'string' && media.url.length > 0) || (typeof media.directPath === 'string' && media.directPath.length > 0))
	)
}

/**
 * The sufficiency gate for a stored-message lookup (D-1715-A): a
 * cached message is NOT sufficient when it is a placeholder stub
 * (its content carries no payload at all) or when it carries a
 * media slot whose credentials cannot be used — such a message
 * must be re-fetched rather than hydrated as if it were whole.
 * Messages with real non-media content, and media messages with
 * usable credentials, are sufficient. Never throws.
 */
export const isSufficientStoredMessage = (message: unknown): boolean => {
	if (!isRecord(message) || !isRecord(message.content)) {
		return false
	}

	if (Object.keys(message.content).length === 0) {
		return false
	}

	if (hasMediaSlot(message as unknown as StoredMessage)) {
		return hasUsableMediaCredentials(message)
	}

	return true
}

export interface RecentMessageStoreOptions {
	/** Maximum remembered messages; oldest are evicted first. Defaults to 3000 (D-1709-A). */
	capacity?: number
	/** How long a remembered message stays recoverable, in ms. Defaults to 24 hours (D-1709-A). */
	ttlMs?: number
	now?: () => number
}

const DEFAULT_RECENT_CAPACITY = 3000
const DEFAULT_RECENT_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Recent-message LRU store (D-1709-A): the credential-recovery
 * source for view-once downloads. Bounded by capacity with
 * least-recently-used eviction and a per-entry TTL, both checked
 * lazily on access — the store owns no timers or listeners, and
 * `dispose()` empties it (invariant A). One instance, no
 * module-level state.
 */
export class RecentMessageStore {
	private readonly entries = new Map<string, { message: StoredMessage; storedAt: number }>()
	private readonly capacity: number
	private readonly ttlMs: number
	private readonly now: () => number

	constructor(options: RecentMessageStoreOptions = {}) {
		if (options === null || typeof options !== 'object') {
			fail('recent-store-invalid-options', 'RecentMessageStore options must be an object when supplied')
		}

		const capacity = options.capacity ?? DEFAULT_RECENT_CAPACITY
		if (!Number.isInteger(capacity) || capacity <= 0) {
			fail('recent-store-invalid-options', 'RecentMessageStore capacity must be a positive integer', { capacity })
		}

		const ttlMs = options.ttlMs ?? DEFAULT_RECENT_TTL_MS
		if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
			fail('recent-store-invalid-options', 'RecentMessageStore ttlMs must be a positive finite number of milliseconds', { ttlMs })
		}

		if (options.now !== undefined && typeof options.now !== 'function') {
			fail('recent-store-invalid-options', 'RecentMessageStore now must be a function when supplied')
		}

		this.capacity = capacity
		this.ttlMs = ttlMs
		this.now = options.now ?? Date.now
	}

	/**
	 * The injected clock, hardened (HB-676 addendum 8): the
	 * constructor can only typeof-check the clock — one that throws
	 * when CALLED must surface as a structured error at the call
	 * site, never as the raw host throw.
	 */
	private clockNow(): number {
		try {
			return this.now()
		} catch (error) {
			return fail('recent-store-clock-failed', 'the RecentMessageStore clock threw when called', {
				reason: error instanceof Error ? error.message : String(error)
			})
		}
	}

	/** Remember a stored message, refreshing its recency. The message shape is validated at this boundary. */
	remember(message: StoredMessage): void {
		if (
			!isRecord(message) ||
			typeof message.id !== 'string' ||
			message.id.length === 0 ||
			typeof message.chatId !== 'string' ||
			message.chatId.length === 0 ||
			!isRecord(message.content)
		) {
			fail('recent-store-invalid-message', 'RecentMessageStore.remember requires a stored message with id, chatId and content')
		}

		const key = RecentMessageStore.keyOf(message.chatId, message.id)
		this.entries.delete(key)
		this.entries.set(key, { message, storedAt: this.clockNow() })
		this.prune()
	}

	/** The remembered copy of a message, or undefined when absent or past its TTL. A hit refreshes recency. */
	get(chatId: string, id: string): StoredMessage | undefined {
		const key = RecentMessageStore.keyOf(chatId, id)
		const entry = this.entries.get(key)
		if (entry === undefined) {
			return undefined
		}

		if (this.clockNow() - entry.storedAt > this.ttlMs) {
			this.entries.delete(key)
			return undefined
		}

		this.entries.delete(key)
		this.entries.set(key, entry)
		return entry.message
	}

	get size(): number {
		return this.entries.size
	}

	clear(): void {
		this.entries.clear()
	}

	dispose(): void {
		this.clear()
	}

	private prune(): void {
		const now = this.clockNow()
		for (const [key, entry] of this.entries) {
			if (now - entry.storedAt > this.ttlMs) {
				this.entries.delete(key)
			}
		}

		while (this.entries.size > this.capacity) {
			const oldest = this.entries.keys().next()
			if (oldest.done) {
				break
			}

			this.entries.delete(oldest.value)
		}
	}

	private static keyOf(chatId: string, id: string): string {
		return `${chatId}\n${id}`
	}
}

/** Identity fields a raw-bytes recovery needs from the caller, since the stanza bytes do not carry them in this layer. */
export interface RawMessageBase {
	id: string
	chatId: string
	from: string
	fromMe: boolean
	timestamp: number
}

/**
 * Recover a view-once message from raw message-proto bytes
 * (D-1709-A): the bytes are decoded with this tree's own message
 * parser — which already unwraps the view-once and
 * deviceSentMessage envelopes — and a stored message is rebuilt
 * when the decoded content is view-once media. Bytes that do not
 * decode, or decode to something that is not view-once media,
 * recover nothing and yield undefined.
 */
export const extractViewOnceFromRawMessage = (rawBytes: unknown, base: RawMessageBase): StoredMessage | undefined => {
	if (!(rawBytes instanceof Uint8Array) || rawBytes.length === 0) {
		return undefined
	}

	if (!isRecord(base) || typeof base.id !== 'string' || typeof base.chatId !== 'string') {
		return undefined
	}

	let parsed: ReturnType<typeof parseMessageProto>
	try {
		parsed = parseMessageProto(rawBytes)
	} catch {
		return undefined
	}

	const recovered: StoredMessage = {
		id: base.id,
		chatId: base.chatId,
		from: typeof base.from === 'string' ? base.from : '',
		fromMe: base.fromMe === true,
		timestamp: typeof base.timestamp === 'number' && Number.isFinite(base.timestamp) ? base.timestamp : 0,
		content: parsed.content,
		...(parsed.viewOnce !== undefined ? { viewOnce: parsed.viewOnce } : {})
	}
	const found = mediaOf(recovered)
	if (found === undefined || !isMarkedViewOnce(recovered, found)) {
		return undefined
	}

	return recovered
}

/** Recorded one-call surface: download a view-once message's media through a download port. */
export const downloadViewOnce = (download: ViewOnceDownloadPort, message: StoredMessage, quoted?: StoredMessage): Promise<ViewOnceDownloadResult> =>
	new ViewOnceDownloader(download).downloadViewOnce(message, quoted)
