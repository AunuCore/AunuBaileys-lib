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

import type { MediaType } from './media.js'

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

const isRecord = (value: unknown): value is RecordLike =>
	typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array)

const nonEmptyString = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined)

const finiteNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/** The unavailable-stub reason a node declares through its stub parameters, when it declares one. */
const stubReason = (node: RecordLike): MediaDownloadUnavailableReason | undefined => {
	const raw = node['messageStubParameters']
	const params: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
	for (const param of params) {
		if (typeof param !== 'string') {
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
	const context = node['contextInfo']
	return isRecord(context) && context['isSpoiler'] === true
}

const findMedia = (node: RecordLike): { mediaType: MediaType; record: RecordLike } | undefined => {
	// Instant media keys (D-1506-B, recorded classification): an
	// instant image classifies as image; an instant video classifies
	// as gif when its gifPlayback flag is set, as video otherwise.
	const instantImage = node['instantImageMessage']
	if (isRecord(instantImage)) {
		return { mediaType: 'image', record: instantImage }
	}

	const instantVideo = node['instantVideoMessage']
	if (isRecord(instantVideo)) {
		return { mediaType: instantVideo['gifPlayback'] === true ? 'gif' : 'video', record: instantVideo }
	}

	// Sticker envelopes carrying their media fields directly instead
	// of an inner `message` (F1): a lottie sticker classifies as a
	// sticker, and so does the sticker half of an audio sticker. A
	// record without media fields is not classified here — the
	// wrapper descent below handles its inner message instead.
	for (const key of ['lottieStickerMessage', 'audioStickerMessage'] as const) {
		const value = node[key]
		if (isRecord(value) && (value['mediaKey'] !== undefined || value['url'] !== undefined || value['directPath'] !== undefined)) {
			return { mediaType: 'sticker', record: value }
		}
	}

	for (const [key, mediaType] of MEDIA_KEYS) {
		const value = node[key]
		if (isRecord(value)) {
			return { mediaType, record: value }
		}
	}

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
	const stickerAudio = node['stickerAudio']
	if (isRecord(stickerAudio)) {
		for (const [slot, mediaType] of [['sticker', 'sticker'], ['audio', 'audio']] as const) {
			const half = stickerAudio[slot]
			if (!isRecord(half)) {
				continue
			}

			const { media, hasKey, hasLocation } = extractMedia(half)
			if ((hasKey || isPlaintextMedia(media)) && hasLocation) {
				return { mediaType, record: half }
			}
		}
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
	for (let depth = 0; depth <= MAX_UNWRAP_DEPTH; depth++) {
		if (!isRecord(current) || visited.has(current)) {
			return undefined
		}

		visited.add(current)
		const found = findMedia(current)
		if (found !== undefined) {
			return found.mediaType
		}

		let next: unknown
		for (const key of WRAPPER_KEYS) {
			const value = current[key]
			if (isRecord(value)) {
				next = isRecord(value['message']) ? value['message'] : value
				break
			}
		}

		if (next === undefined) {
			if (isRecord(current['content'])) {
				next = current['content']
			} else if (isRecord(current['message'])) {
				next = current['message']
			} else {
				return undefined
			}
		}

		current = next
	}

	return undefined
}

const findLocation = (node: RecordLike): InspectedLocation | undefined => {
	for (const key of LOCATION_KEYS) {
		const value = node[key]
		if (!isRecord(value)) {
			continue
		}

		const latitude = finiteNumber(value['degreesLatitude'] ?? value['latitude'])
		const longitude = finiteNumber(value['degreesLongitude'] ?? value['longitude'])
		if (latitude !== undefined && longitude !== undefined) {
			return { degreesLatitude: latitude, degreesLongitude: longitude }
		}
	}

	return undefined
}

const extractMedia = (record: RecordLike): { media: InspectedMedia; hasKey: boolean; hasLocation: boolean } => {
	const media: InspectedMedia = {}
	const key = record['mediaKey']
	// Only a non-empty byte key is usable by a download: a string key
	// cannot be handed to the downloader as-is, so counting it as
	// present would report a 'ready' verdict whose media carries no
	// key at all (HB-633). A string key classifies as missing, like
	// the empty string already did.
	// The key must be exactly 32 bytes (HB-633 addendum 2): the
	// downloader rejects any other length and the upload path is
	// equally strict, so a shorter or longer byte key classifies as
	// missing instead of earning a 'ready' verdict it cannot fulfil.
	const hasKey = key instanceof Uint8Array && key.byteLength === 32
	if (key instanceof Uint8Array && key.byteLength === 32) {
		media.mediaKey = key
	}

	const directPath = nonEmptyString(record['directPath'])
	if (directPath !== undefined) {
		media.directPath = directPath
	}

	const url = nonEmptyString(record['url'])
	if (url !== undefined) {
		media.url = url
	}

	const mimetype = nonEmptyString(record['mimetype'])
	if (mimetype !== undefined) {
		media.mimetype = mimetype
	}

	// The hashes must be exactly 32 bytes too (HB-633 addendum 3):
	// the downloader rejects any other length, so returning a
	// shorter or longer digest would earn a 'ready' verdict the
	// returned media cannot fulfil — a wrong-length hash is not
	// returned, like the string key in HB-633 proper.
	if (record['fileSha256'] instanceof Uint8Array && record['fileSha256'].byteLength === 32) {
		media.fileSha256 = record['fileSha256']
	}

	if (record['fileEncSha256'] instanceof Uint8Array && record['fileEncSha256'].byteLength === 32) {
		media.fileEncSha256 = record['fileEncSha256']
	}

	const fileLength = finiteNumber(record['fileLength'])
	if (fileLength !== undefined && fileLength >= 0) {
		media.fileLength = Math.trunc(fileLength)
	}

	return { media, hasKey, hasLocation: directPath !== undefined || url !== undefined }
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
	const visited = new Set<object>()
	let current: unknown = input

	const unavailable = (reason: MediaDownloadUnavailableReason, mediaType?: MediaType): MediaDownloadInspection => {
		const result: MediaDownloadInspection = { status: 'unavailable', reason, viewOnce, spoiler, wrappers: [...wrappers] }
		if (mediaType !== undefined) {
			result.mediaType = mediaType
		}

		return result
	}

	for (;;) {
		if (!isRecord(current)) {
			return unavailable('message-absent')
		}

		if (visited.has(current)) {
			return unavailable('wrapper-cycle')
		}

		visited.add(current)
		// Only a genuinely truthy marker counts (HB-687): falsy wire
		// values such as 0, null or '' mean the flag is unset, so
		// treating mere presence as a mark would condemn ordinary
		// messages as view-once. The recorded truthy forms are the
		// boolean true and the numeric 1.
		if (current['viewOnce'] === true || current['viewOnce'] === 1) {
			viewOnce = true
		}

		if (spoilerOf(current)) {
			spoiler = true
		}

		const stub = stubReason(current)
		if (stub !== undefined) {
			return unavailable(stub)
		}

		const found = findMedia(current)
		if (found !== undefined) {
			if (found.record['viewOnce'] === true || found.record['viewOnce'] === 1) {
				viewOnce = true
			}

			if (spoilerOf(found.record)) {
				spoiler = true
			}

			const { media, hasKey, hasLocation } = extractMedia(found.record)
			// The plaintext exception (HB-633 addendum 4): a blob
			// whose hashes prove it was stored unencrypted downloads
			// fine with NO media key (MediaService.downloadMedia),
			// so reporting it 'missing-media-key' here contradicted
			// the downloader and made hosts skip media that would
			// have downloaded.
			if (!hasKey && !isPlaintextMedia(media)) {
				return unavailable('missing-media-key', found.mediaType)
			}

			if (!hasLocation) {
				return unavailable('missing-media-location', found.mediaType)
			}

			return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], mediaType: found.mediaType, media }
		}

		const location = findLocation(current)
		if (location !== undefined) {
			return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], location }
		}

		// Descend one layer: a wrapper field, the parsed `content`
		// entry, or a bare `message` envelope, in that order.
		let next: unknown
		let wrapper: string | undefined
		for (const key of WRAPPER_KEYS) {
			const value = current[key]
			if (isRecord(value)) {
				wrapper = key
				next = isRecord(value['message']) ? value['message'] : value
				break
			}
		}

		if (wrapper === undefined) {
			if (isRecord(current['content'])) {
				next = current['content']
			} else if (isRecord(current['message'])) {
				next = current['message']
			} else {
				break
			}
		}

		if (wrapper !== undefined) {
			if (wrappers.length >= MAX_UNWRAP_DEPTH) {
				return unavailable('wrapper-too-deep')
			}

			wrappers.push(wrapper)
			if (VIEW_ONCE_WRAPPERS.has(wrapper)) {
				viewOnce = true
			}

			if (SPOILER_WRAPPERS.has(wrapper)) {
				spoiler = true
			}
		}

		current = next
	}

	return unavailable(viewOnce ? 'view-once-unavailable' : 'missing-media')
}
