// Plain sticker helper: turns raw sticker WebP bytes into a ready
// sticker content value. The recorded send behaviour reads the WebP's
// own metadata — canvas size and the animation flag — and stamps it
// onto the sticker message (width/height/isAnimated), instead of
// trusting caller-supplied dimensions. The helper validates the
// RIFF/WEBP container, probes the canvas (VP8 lossy, VP8L lossless,
// or the VP8X header of an extended file) and the animation flag
// (VP8X bit 0x02 or an ANIM chunk) from the bytes themselves,
// optionally stamps pack metadata into the WebP EXIF (D-1100-A,
// sticker-exif.ts), uploads through an injected port, and assembles
// the sticker content through the shared proto encoder — so the
// returned protoBytes are exactly what the sender path will deliver.
//
// All validation failures are structured KernelErrors: data
// validation uses the established 'service/invalid-request' code,
// missing ports use their own service/* codes, mirroring the
// sound-sticker pipeline. Media conversion (photo/GIF/video to WebP)
// is NOT part of this helper — it stays with the host's converter
// ports, as on the photo-reactions surface.

import { classifyAddress } from '../identity/identity.js'
import { KernelError } from '../kernel/errors.js'
import type { BuilderSender } from './message-builder.js'
import { isValidMediaDirectPath, type MediaType } from './media.js'
import { buildMessageProto, type ContentInput, type StickerInput } from './message-proto.js'
import {
	isWebPBuffer,
	webpCanvasSize,
	webpIsAnimated,
	writeStickerExifToWebP,
	type StickerExifData
} from './sticker-exif.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`service/${code}`, message, context)
}

const invalid = (message: string, context?: Record<string, unknown>): never =>
	fail('invalid-request', message, context)

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

/** Cap on the raw sticker bytes the helper accepts, matching the recorded sound-sticker sticker cap. */
export const STICKER_MAX_BYTES = 5 * 1024 * 1024

// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// /\s/ guard alone let them ride verbatim into locators and JIDs.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/
// HB-982 addendum 11: mentions take the encoder's 256 bound,
// checked before any copy of the caller's array is made.
const MAX_MENTIONS = 256

// ---- WebP probe ------------------------------------------------------------------------

/** The metadata the helper reads out of a sticker WebP's own bytes. */
export interface StickerWebpInfo {
	width: number
	height: number
	isAnimated: boolean
}

/**
 * Probes raw sticker bytes: the input must be a WebP image whose
 * canvas size can be determined from its headers. Throws a structured
 * 'service/invalid-request' KernelError for a non-WebP input, an
 * oversize buffer, a malformed chunk layout, or a WebP with no
 * readable canvas.
 */
export const inspectStickerWebp = (input: unknown): StickerWebpInfo => {
	if (!(input instanceof Uint8Array) || input.length === 0) {
		return invalid('a sticker requires the WebP bytes as a non-empty Uint8Array')
	}

	if (input.length > STICKER_MAX_BYTES) {
		return invalid(`a sticker is capped at ${STICKER_MAX_BYTES} bytes`, { length: input.length })
	}

	if (!isWebPBuffer(input)) {
		return invalid('a sticker must be a WebP image (RIFF/WEBP container)')
	}

	const size = webpCanvasSize(input)
	if (!size || size.width < 1 || size.height < 1) {
		return invalid('cannot determine the WebP canvas size of the sticker')
	}

	return { width: size.width, height: size.height, isAnimated: webpIsAnimated(input) }
}

// ---- Convenience sender ------------------------------------------------------------------

export interface BuildStickerOptions {
	/** Pack metadata stamped into the WebP EXIF before upload (D-1100-A). */
	pack?: StickerExifData
	/** Forward as `isAvatar` on the sticker message. */
	isAvatar?: boolean
	/** Forward as `isLottie` on the sticker message (D-1076-A). */
	isLottie?: boolean
	/** JIDs to mention via the sticker's contextInfo. */
	mentions?: string[]
}

/** The uploaded-media descriptor a host upload answers with — the shape MediaService.uploadMedia returns. */
export interface StickerUploadedMedia {
	url: string
	fileSha256: Uint8Array
	fileEncSha256?: Uint8Array
	mediaKey?: Uint8Array
	directPath?: string
	mediaKeyTimestamp?: number
}

/** Options a single upload through the port may carry (D-1768-A). */
export interface StickerUploadOptions {
	/** Upload through the recorded newsletter media paths (channel targets). */
	newsletter?: boolean
}

/**
 * Upload port: uploads raw bytes under a media type ('sticker' for
 * the prepared WebP) and answers the uploaded-media descriptor. Hosts
 * wire this to their media upload; the port is the boundary because
 * upload transport belongs to the host's media service. The third
 * argument is optional and backwards-compatible: ports that ignore
 * it keep working for chat targets unchanged.
 */
export type StickerBytesUploadPort = (
	bytes: Uint8Array,
	mediaType: MediaType,
	options?: StickerUploadOptions
) => Promise<StickerUploadedMedia>

export interface BuiltSticker {
	content: ContentInput
	protoBytes: Uint8Array
	sticker: StickerInput
	info: StickerWebpInfo
	/** The exact bytes that were uploaded (EXIF-stamped when pack metadata was supplied). */
	bytes: Uint8Array
}

interface ResolvedBuildStickerOptions {
	pack?: StickerExifData
	isAvatar?: boolean
	isLottie?: boolean
	mentions?: string[]
}

const resolveBuildStickerOptions = (input?: BuildStickerOptions): ResolvedBuildStickerOptions => {
	if (input === undefined) {
		return {}
	}

	if (!isRecord(input)) {
		return invalid('sticker options must be an object when present')
	}

	const record = input as Record<string, unknown>
	const resolved: ResolvedBuildStickerOptions = {}
	// HB-1004 addendum 68: pin pack exactly once — validating one
	// read and assigning a later one let a getter answer a record
	// at the gate and anything else at the assignment.
	const pack = record['pack']
	if (pack !== undefined) {
		if (!isRecord(pack)) {
			return invalid('sticker.pack must be a sticker EXIF metadata object')
		}

		resolved.pack = pack as StickerExifData
	}

	const isAvatar = record['isAvatar']
	if (isAvatar !== undefined) {
		if (typeof isAvatar !== 'boolean') {
			return invalid('sticker.isAvatar must be a boolean')
		}

		resolved.isAvatar = isAvatar as boolean
	}

	const isLottie = record['isLottie']
	if (isLottie !== undefined) {
		if (typeof isLottie !== 'boolean') {
			return invalid('sticker.isLottie must be a boolean')
		}

		resolved.isLottie = isLottie as boolean
	}

	const mentions = record['mentions']
	if (mentions !== undefined) {
		// HB-982 addendum 11: the 256 cap is checked on the
		// pinned length before any element is read — spreading
		// first materialised a caller-sized array whole.
		const mentionCount = Array.isArray(mentions) ? mentions.length : -1
		if (mentionCount < 0 || mentionCount > MAX_MENTIONS) {
			return invalid('sticker.mentions must be an array of JID strings')
		}

		// HB-1004 addendum 31: snapshot the elements before
		// validating — validating the caller's array and then
		// spreading it let a getter element answer a JID at
		// validation and a non-string at the spread.
		const snapshot: unknown[] = []
		for (let index = 0; index < mentionCount; index += 1) {
			snapshot.push((mentions as unknown[])[index])
		}

		if (snapshot.some((jid) => typeof jid !== 'string')) {
			return invalid('sticker.mentions must be an array of JID strings')
		}

		resolved.mentions = snapshot as string[]
	}

	return resolved
}

const validateUploadedMedia = (raw: unknown): StickerUploadedMedia => {
	if (!isRecord(raw)) {
		return invalid('the sticker upload port must answer a media descriptor object')
	}

	// HB-1004 addendum 21: snapshot every field exactly once
	// (byte fields copied), then validate and use the snapshot.
	// Validating one read and assigning a later one let a
	// getter descriptor pass here and fail in the proto
	// encoder with a content/* code instead of this verdict.
	const record = raw as Record<string, unknown>
	const url = record['url']
	const fileSha256 = record['fileSha256']
	const fileEncSha256 = record['fileEncSha256']
	const mediaKey = record['mediaKey']
	const directPath = record['directPath']
	const mediaKeyTimestamp = record['mediaKeyTimestamp']
	// HB-1018 addendum 15: whitespace anywhere in the locator
	// is refused, not carried verbatim into the content.
	// Addendum 25: the same for C0/DEL controls.
	if (typeof url !== 'string' || url.length === 0 || CONTROL_OR_SPACE.test(url)) {
		return invalid('the sticker upload port must answer a descriptor with a non-empty url')
	}

	if (!(fileSha256 instanceof Uint8Array)) {
		return invalid('the sticker upload port must answer a descriptor with fileSha256 bytes')
	}

	const descriptor: StickerUploadedMedia = {
		url,
		fileSha256: new Uint8Array(fileSha256)
	}
	if (fileEncSha256 !== undefined) {
		if (!(fileEncSha256 instanceof Uint8Array)) {
			return invalid('the sticker upload port answered a descriptor with a non-byte fileEncSha256')
		}

		descriptor.fileEncSha256 = new Uint8Array(fileEncSha256)
	}

	if (mediaKey !== undefined) {
		if (!(mediaKey instanceof Uint8Array)) {
			return invalid('the sticker upload port answered a descriptor with a non-byte mediaKey')
		}

		descriptor.mediaKey = new Uint8Array(mediaKey)
	}

	if (directPath !== undefined) {
		// HB-1021: the descriptor locator is held to the same rule
		// the downloader enforces.
		if (!isValidMediaDirectPath(directPath)) {
			return invalid('the sticker upload port answered a descriptor with a malformed directPath')
		}

		descriptor.directPath = directPath
	}

	if (mediaKeyTimestamp !== undefined) {
		if (typeof mediaKeyTimestamp !== 'number' || !Number.isFinite(mediaKeyTimestamp)) {
			return invalid('the sticker upload port answered a descriptor with a non-finite mediaKeyTimestamp')
		}

		descriptor.mediaKeyTimestamp = mediaKeyTimestamp
	}

	return descriptor
}

/**
 * Builds a plain sticker end to end, short of delivery: validates and
 * probes the raw WebP, stamps the pack metadata into its EXIF when
 * the pack option is set, uploads the prepared bytes ('sticker')
 * through the upload port, and assembles the sticker content through
 * the shared proto encoder with the probed width/height/isAnimated
 * stamped on it.
 */
export const buildSticker = async (
	upload: StickerBytesUploadPort,
	bytesInput: unknown,
	optionsInput?: BuildStickerOptions,
	uploadOptions?: StickerUploadOptions
): Promise<BuiltSticker> => {
	if (typeof upload !== 'function') {
		return fail('sticker-no-upload', 'buildSticker requires an upload port function')
	}

	const options = resolveBuildStickerOptions(optionsInput)
	const info = inspectStickerWebp(bytesInput)
	// HB-1004 addendum 8: copy the caller's bytes before the
	// upload await — uploading the live buffer let a mutation
	// mid-upload send different bytes than the probed info
	// describes, and the returned bytes aliased the caller's.
	const source = new Uint8Array(bytesInput as Uint8Array)
	const bytes = options.pack !== undefined ? writeStickerExifToWebP(source, options.pack) : source
	// HB-807: the size cap is re-checked AFTER the EXIF stamp —
	// inspectStickerWebp only saw the source bytes, so a large
	// pack name could push the stamped sticker past the cap and
	// it was uploaded anyway.
	if (bytes.length > STICKER_MAX_BYTES) {
		return invalid(`a sticker is capped at ${STICKER_MAX_BYTES} bytes`, { length: bytes.length })
	}

	let uploadedRaw: unknown
	try {
		// HB-1004 addendum 50: the upload port gets its own copy —
		// mutating it must not change the bytes handed back.
		uploadedRaw = await upload(new Uint8Array(bytes), 'sticker', uploadOptions)
	} catch (error) {
		return fail('sticker-upload-failed', 'the sticker upload port failed', {
			reason: error instanceof Error ? error.message : String(error)
		})
	}

	const uploaded = validateUploadedMedia(uploadedRaw)
	const sticker: StickerInput = {
		url: uploaded.url,
		mimetype: 'image/webp',
		fileSha256: uploaded.fileSha256,
		...(uploaded.fileEncSha256 !== undefined ? { fileEncSha256: uploaded.fileEncSha256 } : {}),
		...(uploaded.mediaKey !== undefined ? { mediaKey: uploaded.mediaKey } : {}),
		...(uploaded.directPath !== undefined ? { directPath: uploaded.directPath } : {}),
		fileLength: bytes.length,
		...(uploaded.mediaKeyTimestamp !== undefined ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp } : {}),
		width: info.width,
		height: info.height,
		...(info.isAnimated ? { isAnimated: true } : {}),
		...(options.isAvatar !== undefined ? { isAvatar: options.isAvatar } : {}),
		...(options.isLottie !== undefined ? { isLottie: options.isLottie } : {}),
		...(options.mentions !== undefined && options.mentions.length > 0 ? { mentions: options.mentions } : {})
	}
	// HB-1004 addendum 50: content carries its own sticker copy —
	// mutating the returned sticker must not rewrite the content
	// the proto bytes were built from.
	const content: ContentInput = {
		sticker: {
			...sticker,
			...(sticker.mentions !== undefined ? { mentions: [...sticker.mentions] } : {})
		}
	}
	const protoBytes = buildMessageProto(content)
	return { content, protoBytes, sticker, info, bytes }
}

/**
 * Convenience sender mirroring the recorded sendSticker surface:
 * builds the sticker through buildSticker and delivers it through
 * the sender port's normal content path.
 */
export const sendSticker = async (
	sender: BuilderSender,
	jidInput: unknown,
	bytesInput: unknown,
	upload: StickerBytesUploadPort,
	optionsInput?: BuildStickerOptions
): Promise<BuiltSticker> => {
	// HB-1004 addendum 61: pin sender.send exactly once —
	// validating it and re-reading it for the call let a getter
	// flip to an unvalidated function (or throw raw) after the
	// upload had already landed.
	const send = sender !== null && sender !== undefined && typeof sender === 'object' ? sender.send : undefined
	if (typeof send !== 'function') {
		return fail('sticker-no-sender', 'sendSticker requires a sender port with a send() method')
	}

	if (typeof jidInput !== 'string' || jidInput.length === 0 || CONTROL_OR_SPACE.test(jidInput)) {
		return invalid('sendSticker requires the target chat JID as a non-empty string')
	}

	// Channel parity (D-1768-A): a newsletter target uploads through
	// the newsletter paths; a chat target passes no flag, exactly as
	// on the sound-sticker surface.
	const uploadOptions: StickerUploadOptions | undefined =
		classifyAddress(jidInput as string) === 'newsletter' ? { newsletter: true } : undefined
	const built = await buildSticker(upload, bytesInput, optionsInput, uploadOptions)
	await send.call(sender, jidInput as string, built.content)
	return built
}
