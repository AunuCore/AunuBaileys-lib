// Media download readiness classifier (D-1475-B).
//
// A pure inspection helper: given a message in either of the shapes
// this tree already uses — the wire-shaped message object (media
// under `imageMessage` / `videoMessage` / …, wrappers under
// `viewOnceMessage` / `ephemeralMessage` / …) or the parsed shape
// produced by the message reader (content under `content`, media
// fields directly on the content entry) — it unwraps the wrapper
// chain and reports whether a media download can actually be
// attempted: a media node is present, it carries a media key, and it
// carries a location to fetch from (a direct path or a url). A
// location message needs no download and is ready on its own.
//
// The classifier performs no I/O, never throws on malformed input,
// and bounds its work: at most 16 wrapper layers are unwrapped and a
// visited set stops wrapper cycles, so hostile or corrupt message
// graphs terminate with an 'unavailable' verdict instead of hanging.

import { isValidMediaDirectPath, isValidMediaDownloadUrl, type MediaType } from './media.js'

export interface InspectedMedia {
	mediaKey?: Uint8Array
	directPath?: string
	url?: string
	mimetype?: string
	fileSha256?: Uint8Array
	fileEncSha256?: Uint8Array
	fileLength?: number
}

export interface InspectedLocation {
	degreesLatitude: number
	degreesLongitude: number
}

export type MediaDownloadUnavailableReason =
	| 'message-absent'
	| 'view-once-unavailable'
	| 'missing-media'
	| 'missing-media-key'
	| 'missing-media-location'
	| 'missing-media-hash'
	| 'wrapper-cycle'
	| 'wrapper-too-deep'

export interface MediaDownloadInspection {
	status: 'ready' | 'unavailable'
	reason: 'ready' | MediaDownloadUnavailableReason
	/** True when any layer of the wrapper chain marks the message view-once. */
	viewOnce: boolean
	/**
	 * True when the media node (or a wrapper layer) carries the
	 * recorded context spoiler flag (D-1506-A: `contextInfo.isSpoiler`
	 * on the media message, an object-level fact — its context field
	 * number is recorded nowhere, so this is reported, not decoded
	 * from bytes).
	 */
	spoiler: boolean
	/** Wrapper field names traversed, outermost first. */
	wrappers: string[]
	mediaType?: MediaType
	media?: InspectedMedia
	location?: InspectedLocation
}

const MAX_UNWRAP_DEPTH = 16

/** Largest fileLength the verdict carries: the downloader's 1 GiB ceiling (HB-974 addendum 29). */
const MAX_FILE_LENGTH = 1024 * 1024 * 1024

/** Envelope view-once version marks this tree's parser emits (HB-687 addendum 1) — the same set the downloader recognises. */
const VIEW_ONCE_VERSIONS: ReadonlySet<string> = new Set(['v1', 'v2', 'v2ext'])

const WRAPPER_KEYS = [
	'deviceSentMessage',
	'ephemeralMessage',
	'documentWithCaptionMessage',
	'viewOnceMessage',
	'viewOnceMessageV2',
	'viewOnceMessageV2Extension',
	'editedMessage',
	'associatedChildMessage',
	// Recorded envelope keys the classifier previously did not know
	// (F1): each wraps an inner message under the same `message`
	// slot as the envelopes above, so descent is identical — without
	// them the wrapped media was reported 'missing-media'.
	'lottieStickerMessage',
	'audioStickerMessage',
	'groupMentionedMessage',
	'spoilerMessage'
] as const

const VIEW_ONCE_WRAPPERS: ReadonlySet<string> = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'])

/** Envelopes whose very presence marks the wrapped content as spoiler-hidden (F1). */
const SPOILER_WRAPPERS: ReadonlySet<string> = new Set(['spoilerMessage'])

const MEDIA_KEYS: readonly (readonly [string, MediaType])[] = [
	['imageMessage', 'image'],
	['videoMessage', 'video'],
	['audioMessage', 'audio'],
	['documentMessage', 'document'],
	['stickerMessage', 'sticker'],
	['image', 'image'],
	['video', 'video'],
	['audio', 'audio'],
	['document', 'document'],
	['sticker', 'sticker']
]

const LOCATION_KEYS = ['locationMessage', 'liveLocationMessage', 'location'] as const

const VIEW_ONCE_STUB_PATTERN = /view[_ -]?once[_ -]?unavailable/i
const ABSENT_STUB_PATTERN = /message absent from node/i

type RecordLike = Record<string, unknown>

// HB-1004 addendum 217: the byte probe is judged per field —
// a revoked-proxy media key used to throw inside the guarded
// outer catch and degrade the whole inspection to a generic
// absent verdict, discarding the specific missing-key reason
// and the media type the readable fields already proved.
const isBytes = (value: unknown): value is Uint8Array => {
	try {
		return value instanceof Uint8Array
	} catch {
		return false
	}
}

const isRecord = (value: unknown): value is RecordLike => {
	// HB-1004 addendum 182: the shape probe itself is guarded —
	// Array.isArray / instanceof on a revoked proxy throws, and
	// an unprobeable value names no record.
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array)
	} catch {
		return false
	}
}

/** One guarded field read: an unreadable field reads as absent (HB-1004 addendum 182). */
const readField = (node: RecordLike, key: string): unknown => {
	try {
		return node[key]
	} catch {
		return undefined
	}
}

// HB-1018 addendum 15: a whitespace-only mimetype names no type
// and is dropped from the verdict, like the empty string.
// Addendum 25: a C0/DEL-bearing mimetype names no type either —
// controls are not whitespace, so the trim check alone let them
// ride into the verdict verbatim.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const nonEmptyString = (value: unknown): string | undefined =>
	// HB-982 addendum 42: an overlong mimetype names no type
	// either — a 1.000.000-char mimetype rode into the verdict
	// verbatim.
	typeof value === 'string' && value.length <= 256 && value.trim().length > 0 && !CONTROL.test(value) ? value : undefined

// HB-1004 addendum 68: an own 'length'/'byteLength' property
// shadows the typed-array accessors, so a 1-byte key could claim
// 32 and earn a 'ready' verdict its copy cannot fulfil (and a
// real 32-byte key claiming 1 was refused). The prototype
// getter reports the view's real length.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype) as object,
	'length'
)?.get
const trueByteLength = (value: Uint8Array): number => {
	// HB-1004 addendum 144: the intrinsic getter throws on a
	// Proxy-wrapped view; report -1 so the key/hash gates
	// classify it as missing instead of degrading the whole
	// inspection to a generic absent verdict.
	try {
		return typedArrayLengthGetter === undefined ? value.length : (typedArrayLengthGetter.call(value) as number)
	} catch {
		return -1
	}
}

const finiteNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/** Stub parameters scanned for an unavailable reason (HB-982 addendum 18): the recorded stubs name their reason in the first entries, so the scan stops at this bound instead of spreading a peer-sized array whole. */
const MAX_STUB_PARAMETERS_SCANNED = 64
/** HB-982 addendum 57: raw stub entries examined per node — the scanned cap counts string parameters actually tested, so non-string entries ahead of a real stub no longer spend it; this separate budget keeps the scan bounded. */
const MAX_STUB_PARAMETERS_EXAMINED = 8192

/** The unavailable-stub reason a node declares through its stub parameters, when it declares one. */
const stubReason = (node: RecordLike): MediaDownloadUnavailableReason | undefined => {
	// HB-1004 addendum 182: the stub read is guarded per field —
	// a throwing messageStubParameters getter (or a proxy array
	// whose iteration throws) used to discard the whole
	// inspection; an unreadable stub declares no reason.
	const raw = readField(node, 'messageStubParameters')
	const params: unknown[] = []
	try {
		if (Array.isArray(raw)) {
			// HB-982 addendum 57: collect up to the scanned cap of
			// STRING parameters — taking the first 64 raw entries let
			// 64 non-strings shadow the stub reason behind them.
			let examined = 0
			for (const entry of raw as unknown[]) {
				examined += 1
				if (examined > MAX_STUB_PARAMETERS_EXAMINED || params.length >= MAX_STUB_PARAMETERS_SCANNED) {
					break
				}
				if (typeof entry === 'string') {
					params.push(entry)
				}
			}
		} else if (typeof raw === 'string') {
			params.push(raw)
		}
	} catch {
		return undefined
	}

	for (const param of params) {
		if (typeof param !== 'string') {
			continue
		}

		// HB-982 addendum 57: a stub reason is a short phrase; an
		// overlong parameter is not pattern-scanned whole.
		if (param.length > 1024) {
			continue
		}

		if (VIEW_ONCE_STUB_PATTERN.test(param)) {
			return 'view-once-unavailable'
		}

		if (ABSENT_STUB_PATTERN.test(param)) {
			return 'message-absent'
		}
	}

	return undefined
}

/** The recorded context spoiler flag of one node (D-1506-A), shape-guarded. */
const spoilerOf = (node: RecordLike): boolean => {
	// HB-1004 addendum 182: both reads are guarded — a throwing
	// contextInfo (or isSpoiler) getter used to degrade the
	// whole inspection to message-absent; unreadable is unspoiled.
	// HB-687 addendum 2: the content shape carries the mark on
	// the media record itself (`spoiler: true`, the form
	// mediaSpoilerOf reads) — judging only the wire context
	// flag reported such media unspoiled, and host blur policy
	// keyed on this verdict showed it bare.
	if (readField(node, 'spoiler') === true) {
		return true
	}

	const context = readField(node, 'contextInfo')
	return isRecord(context) && readField(context, 'isSpoiler') === true
}

type ExtractedMedia = { media: InspectedMedia; hasKey: boolean; hasLocation: boolean; hasHash: boolean }
const findMedia = (node: RecordLike): { mediaType: MediaType; record: RecordLike; extracted?: ExtractedMedia } | undefined => {
	// HB-984 addendum 2: candidates are collected in the
	// established order and the first COMPLETE one wins — a
	// first record missing its key or location used to shadow
	// a complete sibling and report the message unavailable.
	// Completeness is the stickerAudio/product discipline
	// below: a usable key (or the plaintext hash pair) plus a
	// location. When no candidate is complete, the first one
	// is reported so the unavailable verdict names the same
	// record it always did.
	const candidates: Array<{ mediaType: MediaType; record: RecordLike }> = []
	// Instant media keys (D-1506-B, recorded classification): an
	// instant image classifies as image; an instant video classifies
	// as gif when its gifPlayback flag is set, as video otherwise.
	// HB-1004 addendum 182: every slot read is guarded — an
	// unreadable slot is no candidate, never a discarded verdict.
	const instantImage = readField(node, 'instantImageMessage')
	if (isRecord(instantImage)) {
		candidates.push({ mediaType: 'image', record: instantImage })
	}

	const instantVideo = readField(node, 'instantVideoMessage')
	if (isRecord(instantVideo)) {
		candidates.push({ mediaType: readField(instantVideo, 'gifPlayback') === true ? 'gif' : 'video', record: instantVideo })
	}

	// Sticker envelopes carrying their media fields directly instead
	// of an inner `message` (F1): a lottie sticker classifies as a
	// sticker, and so does the sticker half of an audio sticker. A
	// record without media fields is not classified here — the
	// wrapper descent below handles its inner message instead.
	for (const key of ['lottieStickerMessage', 'audioStickerMessage'] as const) {
		const value = readField(node, key)
		if (
			isRecord(value) &&
			(readField(value, 'mediaKey') !== undefined || readField(value, 'url') !== undefined || readField(value, 'directPath') !== undefined)
		) {
			candidates.push({ mediaType: 'sticker', record: value })
		}
	}

	for (const [key, mediaType] of MEDIA_KEYS) {
		const value = readField(node, key)
		if (isRecord(value)) {
			candidates.push({ mediaType, record: value })
		}
	}

	// HB-1004 addendum 17: the completeness extraction is the
	// ONE read of the record's fields — returning it with the
	// candidate keeps the caller from re-reading flipping
	// getters and judging a different record than the one
	// that proved complete.
	let first: { mediaType: MediaType; record: RecordLike; extracted: ExtractedMedia } | undefined
	for (const candidate of candidates) {
		const extracted = extractMedia(candidate.record, candidate.mediaType)
		first ??= { ...candidate, extracted }
		if ((extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash) {
			return { ...candidate, extracted }
		}
	}

	// HB-984 addendum 8: an incomplete main candidate no
	// longer shadows the nested slots below — returning it
	// here reported missing-media-key for a node whose
	// stickerAudio/product half was complete. The nested
	// blocks judge first; the incomplete candidate stands
	// only when no nested half is complete either.
	// Sound stickers (HB-984): the parsed shape nests the two media
	// halves under `stickerAudio` instead of a top-level media key,
	// so the walk above never classified them and a fully keyed,
	// located sound sticker reported 'missing-media'. Report the
	// first COMPLETE half, sticker before audio: a half counts only
	// when it carries what a download needs — a usable key (or the
	// plaintext hash pair, the HB-633 addendum 4 exception) plus a
	// location — so an incomplete sticker never shadows a complete
	// audio half, and when neither half is complete the message
	// stays 'missing-media' as before.
	const stickerAudio = readField(node, 'stickerAudio')
	if (isRecord(stickerAudio)) {
		for (const [slot, mediaType] of [['sticker', 'sticker'], ['audio', 'audio']] as const) {
			const half = readField(stickerAudio, slot)
			if (!isRecord(half)) {
				continue
			}

			// HB-1004 addendum 166: the completeness extraction
			// rides with the candidate exactly as on the main
			// path above — returning only the record let the
			// caller re-extract and judge a second, possibly
			// flipped, read of the half that just proved complete.
			const extracted = extractMedia(half, mediaType)
			if ((extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash) {
				return { mediaType, record: half, extracted }
			}
		}
	}

	// Product image (HB-984 addendum 1): the parsed shape nests the
	// product's media under `product.image`, another slot the walk
	// above never classified, so a fully keyed, located product
	// image reported 'missing-media' and getMediaType returned
	// undefined even though 'product' is a recorded media type.
	// The stickerAudio completeness discipline applies: the image
	// counts only when it carries what a download needs — a usable
	// key (or the plaintext hash pair) plus a location the
	// downloader accepts — so a product without a complete image
	// stays 'missing-media' as before.
	const product = readField(node, 'product')
	const productImage = isRecord(product) ? readField(product, 'image') : undefined
	if (isRecord(productImage)) {
		const image = productImage
		// HB-1004 addendum 166: same single-read discipline as
		// the stickerAudio branch — the extraction that proved
		// completeness is the one the caller judges.
		const extracted = extractMedia(image, 'product')
		if ((extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash) {
			return { mediaType: 'product', record: image, extracted }
		}
	}

	if (first !== undefined) {
		return first
	}

	return undefined
}

/**
 * The media type of a message-shaped value (D-1506-B): the same
 * wrapper descent and key classification the download inspection
 * uses, reporting only the type. Unclassifiable or malformed input
 * yields undefined; the walk is bounded and cycle-guarded exactly
 * like the inspection's.
 */
export const getMediaType = (input: unknown): MediaType | undefined => {
	const visited = new Set<object>()
	let current: unknown = input
	// HB-1004 addendum 124: the walk never throws — a throwing
	// getter anywhere in the graph (an imageMessage accessor
	// above all) degrades to "unclassifiable", not a raw escape.
	try {
		return getMediaTypeWalk(visited, current)
	} catch {
		return undefined
	}
}

/**
 * One descent step's candidates in the established order
 * (wrapper fields, then `content`, then `message`), each slot
 * snapshotted exactly once (HB-1004 addendum 26).
 */
const descentCandidates = (node: RecordLike): Array<{ next: RecordLike; wrapper?: string }> => {
	// HB-1004 addendum 182: the slot reads are guarded like
	// findMedia's — an unreadable descent slot is no candidate.
	const candidates: Array<{ next: RecordLike; wrapper?: string }> = []
	for (const key of WRAPPER_KEYS) {
		const value = readField(node, key)
		if (isRecord(value)) {
			const inner = readField(value, 'message')
			candidates.push({ next: isRecord(inner) ? inner : value, wrapper: key })
		}
	}

	const content = readField(node, 'content')
	if (isRecord(content)) {
		candidates.push({ next: content })
	}

	const message = readField(node, 'message')
	if (isRecord(message)) {
		candidates.push({ next: message })
	}

	return candidates
}

/**
 * HB-633 addendum 8: whether descending into this node can
 * reach any verdict-bearing content (media, a location, or a
 * stub reason) within the remaining unwrap budget. An empty
 * first wrapper (`ephemeralMessage: {}`) used to win the
 * descent and shadow a complete media behind a later wrapper.
 */
// HB-633 addendum 10: the budget is the descents the
// caller still has, not a fresh allowance — the probe
// used to re-grant MAX_UNWRAP_DEPTH+1 at every level, so
// a verdict 17 descents down read as reachable and the
// walk then died wrapper-too-deep on the productive
// branch instead of taking a reachable one. The memo is
// per-budget: a node revisited with no more budget than
// its last visit cannot newly reach a verdict, and a
// node reached with budget already spent is not a
// verdict however it looks.
type FoundMedia = { mediaType: MediaType; record: RecordLike; extracted?: ExtractedMedia }

/** True when the found candidate can actually be downloaded (usable key or plaintext pair, plus a location). */
const isCompleteFound = (found: FoundMedia): boolean => {
	const extracted = found.extracted ?? extractMedia(found.record, found.mediaType)
	return (extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash
}

/**
 * HB-984 addendum 4: verdict tiers for the descent choice. A
 * complete verdict (downloadable media, or a location for the
 * inspection) outranks an incomplete one (media missing its key
 * or location, or a stub): counting an incomplete candidate as
 * verdict-reaching let its branch win the descent over a sibling
 * branch carrying complete media. For the media-type walk a
 * location names no type, so only media tiers count there.
 */
const nodeVerdictTier = (node: RecordLike, forMediaType: boolean): number => {
	const found = findMedia(node)
	if (found !== undefined && isCompleteFound(found)) {
		return 2
	}

	if (!forMediaType && findLocation(node) !== undefined) {
		return 2
	}

	if (found !== undefined) {
		return 1
	}

	if (!forMediaType && stubReason(node) !== undefined) {
		return 1
	}

	return 0
}

// HB-982 addendum 117: one examined budget shared by
// every descent probe of an inspection — the per-probe
// memo alone let the two tiers × every candidate ×
// every level re-examine the same nodes without bound
// (a 37-node DAG paid 17k field reads). Past the budget
// the probe answers "no verdict this way" and the walk
// falls back to its first candidate, still bounded by
// the depth and cycle guards.
const MAX_DESCENT_EXAMINED = 8192

interface DescentBudget {
	examined: number
}

const leadsToVerdictTier = (
	node: RecordLike,
	budget: number,
	memo: Map<object, number>,
	minTier: number,
	forMediaType: boolean,
	descentBudget: DescentBudget
): boolean => {
	if (budget < 0) {
		return false
	}

	const seenBudget = memo.get(node)
	if (seenBudget !== undefined && seenBudget >= budget) {
		return false
	}

	memo.set(node, budget)
	if (descentBudget.examined >= MAX_DESCENT_EXAMINED) {
		return false
	}

	descentBudget.examined += 1
	if (nodeVerdictTier(node, forMediaType) >= minTier) {
		return true
	}

	if (budget === 0) {
		return false
	}

	return descentCandidates(node).some((candidate) => leadsToVerdictTier(candidate.next, budget - 1, memo, minTier, forMediaType, descentBudget))
}

/** The descent candidate to follow: the first reaching a complete verdict within the remaining descents, else the first reaching any verdict, else the first (so depth/cycle verdicts land as before). */
const pickDescent = (
	node: RecordLike,
	remainingDescents: number,
	forMediaType: boolean,
	visited: ReadonlySet<object>,
	descentBudget: DescentBudget
): { next: RecordLike; wrapper?: string } | undefined => {
	const candidates = descentCandidates(node)
	for (const minTier of [2, 1]) {
		// HB-984 addendum 7: the probe memo is seeded with
		// the walk's visited set — a branch leading back
		// to an ancestor was judged by what that ancestor
		// could reach through a sibling the walk never
		// took, outranking a directly complete branch
		// and landing the walk on its own cycle verdict.
		// A visited node reaches no verdict for the probe:
		// the walk itself stops there.
		const memo = new Map<object, number>([[node, remainingDescents]])
		for (const seen of visited) {
			memo.set(seen, remainingDescents)
		}

		for (const candidate of candidates) {
			if (leadsToVerdictTier(candidate.next, remainingDescents - 1, memo, minTier, forMediaType, descentBudget)) {
				return candidate
			}
		}
	}

	return candidates[0]
}

const getMediaTypeWalk = (visited: Set<object>, start: unknown): MediaType | undefined => {
	let current: unknown = start
	// HB-984 addendum 4: an incomplete candidate no longer ends
	// the walk — its type is remembered as the fallback while
	// the descent looks for a complete candidate, exactly as
	// the inspection keeps its incomplete verdict pending.
	let incompleteType: MediaType | undefined
	const descentBudget: DescentBudget = { examined: 0 }
	for (let depth = 0; depth <= MAX_UNWRAP_DEPTH; depth++) {
		if (!isRecord(current) || visited.has(current)) {
			return incompleteType
		}

		visited.add(current)
		const found = findMedia(current)
		if (found !== undefined) {
			if (isCompleteFound(found)) {
				return found.mediaType
			}

			incompleteType ??= found.mediaType
		}

		const descent = pickDescent(current, MAX_UNWRAP_DEPTH - depth, true, visited, descentBudget)
		if (descent === undefined) {
			return incompleteType
		}

		current = descent.next
	}

	return incompleteType
}

const findLocation = (node: RecordLike): InspectedLocation | undefined => {
	for (const key of LOCATION_KEYS) {
		// HB-1004 addendum 182: guarded reads — an unreadable
		// location slot or coordinate names no location.
		const value = readField(node, key)
		if (!isRecord(value)) {
			continue
		}

		// HB-609 addendum 59: judge each spelling on its own —
		// `a ?? b` fell through only on null/undefined, so a
		// corrupt degreesLatitude ('bad') shadowed a valid
		// latitude fallback and a sound location reported
		// missing-media.
		// HB-609 addendum 73: the per-spelling judgement covers
		// the coordinate domain too — a finite but out-of-range
		// degreesLatitude (999) won the fallback choice and
		// then failed the range gate below, discarding the
		// valid latitude spelling beside it. An out-of-range
		// spelling reads as absent for the fallback.
		const inRange = (coordinate: number | undefined, bound: number): number | undefined =>
			coordinate !== undefined && coordinate >= -bound && coordinate <= bound ? coordinate : undefined
		const latitude =
			inRange(finiteNumber(readField(value, 'degreesLatitude')), 90) ?? inRange(finiteNumber(readField(value, 'latitude')), 90)
		const longitude =
			inRange(finiteNumber(readField(value, 'degreesLongitude')), 180) ?? inRange(finiteNumber(readField(value, 'longitude')), 180)
		// HB-633 addendum 6: coordinates are bound to their
		// domains (the encoder refuses out-of-range values) —
		// an impossible latitude/longitude used to report
		// ready, and shadow a valid live location behind it.
		if (
			latitude !== undefined &&
			longitude !== undefined &&
			latitude >= -90 &&
			latitude <= 90 &&
			longitude >= -180 &&
			longitude <= 180
		) {
			return { degreesLatitude: latitude, degreesLongitude: longitude }
		}
	}

	return undefined
}

// HB-633 addendum 7: a mimetype names a type domain, and the
// verdict's mediaType is the domain it must agree with — an
// image carrying text/html (or a sticker carrying a traversal
// string) used to report ready with that mimetype verbatim.
// The base type (before any parameter list, lowercased) must
// be a well-formed type/subtype token pair inside the media
// type's domain; a document names no single domain, so any
// well-formed pair stands. A mimetype outside its domain is
// dropped from the verdict, like the wrong-length hashes.
const MIMETYPE_BASE_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/
const MIMETYPE_DOMAINS: Readonly<Record<string, string>> = {
	image: 'image/',
	video: 'video/',
	audio: 'audio/',
	sticker: 'image/',
	gif: 'video/',
	ptt: 'audio/',
	product: 'image/',
	'thumbnail-image': 'image/',
	'thumbnail-video': 'video/'
}
const mimetypeFitsMediaType = (mimetype: string, mediaType: MediaType): boolean => {
	const base = (mimetype.split(';')[0] as string).trim().toLowerCase()
	if (!MIMETYPE_BASE_SHAPE.test(base)) {
		return false
	}

	const domain = MIMETYPE_DOMAINS[mediaType]
	return domain === undefined || base.startsWith(domain)
}

const extractMedia = (record: RecordLike, mediaType: MediaType): ExtractedMedia => {
	const media: InspectedMedia = {}
	// HB-1004 addenda 8 + 17: snapshot every field exactly
	// once and copy byte fields into the result. Re-reading a
	// hash for the assignment let a getter validate as a
	// 32-byte digest and assign a plain object, breaking the
	// never-throws contract downstream; aliasing the input
	// buffers let later mutation rewrite the verdict.
	// HB-1004 addendum 182: the snapshot reads are guarded — an
	// unreadable field reads as absent, so the key/location
	// verdicts below judge it instead of discarding the verdict.
	const key = readField(record, 'mediaKey')
	const directPathInput = readField(record, 'directPath')
	const urlInput = readField(record, 'url')
	const mimetypeInput = readField(record, 'mimetype')
	const fileSha256Input = readField(record, 'fileSha256')
	const fileEncSha256Input = readField(record, 'fileEncSha256')
	const fileLengthInput = readField(record, 'fileLength')
	// Only a non-empty byte key is usable by a download: a string key
	// cannot be handed to the downloader as-is, so counting it as
	// present would report a 'ready' verdict whose media carries no
	// key at all (HB-633). A string key classifies as missing, like
	// the empty string already did.
	// The key must be exactly 32 bytes (HB-633 addendum 2): the
	// downloader rejects any other length and the upload path is
	// equally strict, so a shorter or longer byte key classifies as
	// missing instead of earning a 'ready' verdict it cannot fulfil.
	const hasKey = isBytes(key) && trueByteLength(key) === 32
	if (hasKey) {
		media.mediaKey = new Uint8Array(key as Uint8Array)
	}

	// HB-633 addendum 5: a locator counts only when the downloader
	// would accept its shape — a relative or parent-segment
	// directPath, and an http or off-allowlist url, are refused by
	// resolveDownloadUrl before any fetch, so counting them as a
	// location earned a 'ready' verdict the returned media could
	// not fulfil. An invalid locator is dropped from the returned
	// media (the addendum 3 discipline for hashes), so a valid
	// companion locator is what a host hands the downloader —
	// the downloader gives directPath absolute priority, and an
	// invalid one riding along would shadow a valid url.
	const directPath = isValidMediaDirectPath(directPathInput) ? directPathInput : undefined
	if (directPath !== undefined) {
		media.directPath = directPath
	}

	let url = isValidMediaDownloadUrl(urlInput) ? urlInput : undefined
	// HB-878 addendum 11: the two locators name ONE blob — a
	// url whose pathname disagrees with the directPath used
	// to report ready beside it, so a host handing both to
	// the downloader (or a proto) carried two different
	// blobs' addresses. The directPath is the locator the
	// downloader prefers, so the disagreeing url is dropped.
	if (url !== undefined && directPath !== undefined) {
		let pathname: string | undefined
		try {
			pathname = new URL(url).pathname
		} catch {
			pathname = undefined
		}

		if (pathname !== directPath) {
			url = undefined
		}
	}

	if (url !== undefined) {
		media.url = url
	}

	const mimetype = nonEmptyString(mimetypeInput)
	if (mimetype !== undefined && mimetypeFitsMediaType(mimetype, mediaType)) {
		media.mimetype = mimetype
	}

	// The hashes must be exactly 32 bytes too (HB-633 addendum 3):
	// the downloader rejects any other length, so returning a
	// shorter or longer digest would earn a 'ready' verdict the
	// returned media cannot fulfil — a wrong-length hash is not
	// returned, like the string key in HB-633 proper.
	if (isBytes(fileSha256Input) && trueByteLength(fileSha256Input) === 32) {
		media.fileSha256 = new Uint8Array(fileSha256Input)
	}

	if (isBytes(fileEncSha256Input) && trueByteLength(fileEncSha256Input) === 32) {
		media.fileEncSha256 = new Uint8Array(fileEncSha256Input)
	}

	// HB-974 addendum 18: a file length is a byte count —
	// a fractional value used to be truncated silently
	// (1.9 reported as 1) and an astronomical one (1e21)
	// reported verbatim under a ready verdict. Outside
	// the safe-integer domain the length is omitted, like
	// a wrong-length hash.
	// HB-974 addendum 29: the range carries the downloader's
	// own ceiling — a length past the 1 GiB download cap
	// names no blob this tree would fetch, so it is omitted
	// the same way instead of riding into a ready verdict.
	const fileLength = finiteNumber(fileLengthInput)
	if (fileLength !== undefined && Number.isSafeInteger(fileLength) && fileLength >= 0 && fileLength <= MAX_FILE_LENGTH) {
		media.fileLength = fileLength
	}

	// HB-982 addendum 107: the plaintext digest is part of a
	// complete media description — a record whose fileSha256
	// is absent or wrong-length downloads on MAC alone but
	// cannot be relayed or verified against its advertised
	// digest, so it surfaces incomplete (missing-media-hash)
	// instead of earning a plain ready verdict.
	return { media, hasKey, hasLocation: directPath !== undefined || url !== undefined, hasHash: media.fileSha256 !== undefined }
}

/**
 * Whether the extracted media describes a plaintext blob (HB-633
 * addendum 4, mirroring the downloader's HB-724 rule in media.ts):
 * the encrypted-blob hash equalling the plaintext hash means the
 * blob was stored unencrypted, so the downloader fetches it
 * without a media key — the inspector must not demand one either.
 * Both hashes reach this helper only when extractMedia found
 * them to be exactly 32 bytes.
 */
const isPlaintextMedia = (media: InspectedMedia): boolean => {
	const plain = media.fileSha256
	const enc = media.fileEncSha256
	if (plain === undefined || enc === undefined || plain.byteLength !== enc.byteLength) {
		return false
	}

	return plain.every((byte, index) => byte === enc[index])
}

export const inspectMediaDownload = (input: unknown): MediaDownloadInspection => {
	const wrappers: string[] = []
	let viewOnce = false
	let spoiler = false
	// HB-982 addendum 43: EVERY descent counts toward the depth
	// cap — the wrapper-only count let a 200.000-deep
	// content/message chain walk whole (the visited set only
	// stops cycles). getMediaType already counts all descents.
	let descents = 0
	const visited = new Set<object>()
	const descentBudget: DescentBudget = { examined: 0 }
	let current: unknown = input

	const unavailable = (reason: MediaDownloadUnavailableReason, mediaType?: MediaType): MediaDownloadInspection => {
		const result: MediaDownloadInspection = { status: 'unavailable', reason, viewOnce, spoiler, wrappers: [...wrappers] }
		if (mediaType !== undefined) {
			result.mediaType = mediaType
		}

		return result
	}

	// HB-1004 addendum 124: the inspection never throws (its
	// documented contract) — a throwing getter anywhere in the
	// walk (a viewOnce accessor above all) degrades to the
	// unavailable verdict with whatever wrappers/flags were
	// already established, never a raw escape.
	// HB-984 addendum 3: an incomplete candidate's verdict is
	// held pending while the walk continues to the location and
	// the descent — it stands only when nothing complete is
	// reachable. The first incomplete candidate met names it.
	// HB-984 addendum 6: a stub verdict is pending in the
	// same slot — the first tier-1 verdict met (stub or
	// incomplete media) names the fallback, and a complete
	// media or location found later in the walk outranks
	// it, exactly as the descent tiers rank them.
	let pending: { reason: MediaDownloadUnavailableReason; mediaType?: MediaType } | undefined
	const pendingVerdict = (): MediaDownloadInspection =>
		pending !== undefined ? unavailable(pending.reason, pending.mediaType) : unavailable('message-absent')

	try {
		for (;;) {
			if (!isRecord(current)) {
				return pending !== undefined ? pendingVerdict() : unavailable('message-absent')
			}

		if (visited.has(current)) {
			return pending !== undefined ? pendingVerdict() : unavailable('wrapper-cycle')
		}

		visited.add(current)
		// Only a genuinely truthy marker counts (HB-687): falsy wire
		// values such as 0, null or '' mean the flag is unset, so
		// treating mere presence as a mark would condemn ordinary
		// messages as view-once. The recorded truthy forms are the
		// boolean true and the numeric 1.
		// HB-687 addendum 1: the envelope version strings this
		// tree's own parser emits ('v1' | 'v2' | 'v2ext') are
		// marks too — the downloader has always recognised them,
		// and an inspector flag of false on such a message
		// misled host policy keyed on it. The media-level
		// numeric reading below keeps its recorded form.
		const viewOnceFlag = readField(current, 'viewOnce')
		if (viewOnceFlag === true || viewOnceFlag === 1 || (typeof viewOnceFlag === 'string' && VIEW_ONCE_VERSIONS.has(viewOnceFlag))) {
			viewOnce = true
		}

		if (spoilerOf(current)) {
			spoiler = true
		}

		// HB-984 addendum 6: the stub no longer closes
		// the walk — a wrapper node carrying a stub AND
		// complete media below it answered the stub
		// verdict without descending. The stub stands
		// only when nothing complete is reachable.
		// HB-984 addendum 5: the same discipline holds
		// within one node — complete media or a location
		// on the stub's own node outranks the stub
		// verdict below instead of being discarded by it.
		const stub = stubReason(current)
		if (stub !== undefined) {
			pending ??= { reason: stub }
		}

		const found = findMedia(current)
		if (found !== undefined) {
			const mediaViewOnceFlag = readField(found.record, 'viewOnce')
			if (mediaViewOnceFlag === true || mediaViewOnceFlag === 1) {
				viewOnce = true
			}

			if (spoilerOf(found.record)) {
				spoiler = true
			}

			const { media, hasKey, hasLocation, hasHash } = found.extracted ?? extractMedia(found.record, found.mediaType)
			// The plaintext exception (HB-633 addendum 4): a blob
			// whose hashes prove it was stored unencrypted downloads
			// fine with NO media key (MediaService.downloadMedia),
			// so reporting it 'missing-media-key' here contradicted
			// the downloader and made hosts skip media that would
			// have downloaded.
			// HB-982 addendum 107: a keyed, located record whose
			// plaintext digest is absent or wrong-length is
			// incomplete the same way — it cannot be verified
			// or relayed, so it does not earn a plain ready.
			if ((hasKey || isPlaintextMedia(media)) && hasLocation && hasHash) {
				return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], mediaType: found.mediaType, media }
			}

			pending ??= {
				reason:
					!hasKey && !isPlaintextMedia(media) ? 'missing-media-key' : !hasLocation ? 'missing-media-location' : 'missing-media-hash',
				mediaType: found.mediaType
			}
		}

		const location = findLocation(current)
		if (location !== undefined) {
			return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], location }
		}

		// Descend one layer: a wrapper field, the parsed `content`
		// entry, or a bare `message` envelope, in that order.
		// HB-1004 addendum 26: snapshot each descent slot
		// exactly once, as in getMediaType above.
		// HB-633 addendum 8: an empty first wrapper no longer
		// shadows a later wrapper carrying complete media —
		// the first candidate that can reach a verdict wins.
		const descent = pickDescent(current, MAX_UNWRAP_DEPTH - descents, false, visited, descentBudget)
		if (descent === undefined) {
			break
		}

		const next: unknown = descent.next
		const wrapper = descent.wrapper

		if (wrapper !== undefined) {
			if (wrappers.length >= MAX_UNWRAP_DEPTH) {
				return pending !== undefined ? pendingVerdict() : unavailable('wrapper-too-deep')
			}

			wrappers.push(wrapper)
			if (VIEW_ONCE_WRAPPERS.has(wrapper)) {
				viewOnce = true
			}

			if (SPOILER_WRAPPERS.has(wrapper)) {
				spoiler = true
			}
		}

			descents += 1
			if (descents > MAX_UNWRAP_DEPTH) {
				return pending !== undefined ? pendingVerdict() : unavailable('wrapper-too-deep')
			}

			current = next
		}
	} catch {
		return pending !== undefined ? pendingVerdict() : unavailable('message-absent')
	}

	if (pending !== undefined) {
		return pendingVerdict()
	}

	return unavailable(viewOnce ? 'view-once-unavailable' : 'missing-media')
}
