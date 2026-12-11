// Sound sticker production pipeline: the stickerAudio content shape
// (spec/content-catalog.md, "Stiker bersuara") needs more than the
// proto encoder — the sticker WebP must carry the SHA-256 of its audio
// in its EXIF under the key "sound-sha256", because that hash is the
// link the receiving client uses to pair sticker and sound. The hash
// is NOT a proto field; it lives only in the WebP EXIF chunk and in
// the caller-side StickerAudioInput.soundSha256 record.
//
// This module ports that production behaviour in v3 idiom: pure
// byte-level helpers for the hash and the EXIF stamp (offline, no I/O),
// plus a convenience sender over injected ports — a sender port (the
// BuilderSender contract, as in relay-extras) and an upload port the
// host wires to its media upload (MediaService.uploadMedia answers
// exactly the descriptor shape the port returns). All validation
// failures are structured KernelErrors: data validation uses the
// established 'service/invalid-request' code (the same code
// MediaService.uploadMedia raises for bad upload input), missing
// ports use their own service/* codes, mirroring relay-extras.
//
// The WebP chunk surgery and the TIFF/JSON EXIF payload shape are
// shared with the general sticker metadata surface (D-1100-A) and
// live in sticker-exif.ts; this module stamps the one recorded key
// it owns, "sound-sha256", through that machinery.

import { createHash } from 'node:crypto'

import { classifyAddress } from '../identity/identity.js'
import { KernelError } from '../kernel/errors.js'
import type { BuilderSender } from './message-builder.js'
import { isValidMediaDirectPath, type MediaType } from './media.js'
import {
	buildMessageProto,
	type AudioInput,
	type ContentInput,
	type StickerAudioInput,
	type StickerInput
} from './message-proto.js'
import { buildExifChunkData, isWebPBuffer, writeWebpExif } from './sticker-exif.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`service/${code}`, message, context)
}

const invalid = (message: string, context?: Record<string, unknown>): never =>
	fail('invalid-request', message, context)

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// /\s/ guard alone let them ride verbatim into locators and JIDs.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/
// HB-982 addendum 11: mentions take the encoder's 256 bound,
// checked before any copy of the caller's array is made.
const MAX_MENTIONS = 256

/** Local bounds on the raw media the convenience accepts, matching the recorded sound-sticker limits. */
export const SOUND_STICKER_MAX_STICKER_BYTES = 5 * 1024 * 1024
export const SOUND_STICKER_MAX_AUDIO_BYTES = 16 * 1024 * 1024

// ---- SHA-256 -------------------------------------------------------------------

/** Hex SHA-256 of the audio bytes — the value stamped into the sticker EXIF and recorded as soundSha256. */
export const computeSoundSha256 = (audioBytes: Uint8Array): string => {
	if (!(audioBytes instanceof Uint8Array)) {
		return invalid('computeSoundSha256 requires the audio bytes as a Uint8Array')
	}

	return createHash('sha256').update(audioBytes).digest('hex')
}

// ---- WebP EXIF stamp -------------------------------------------------------------

/**
 * Writes the "sound-sha256" EXIF into a WebP sticker, through the
 * shared sticker-exif machinery: any existing EXIF chunk is replaced,
 * the VP8X EXIF flag (0x08) is set — a VP8X header is synthesised for
 * plain VP8/VP8L files — and the RIFF size is rebuilt. Stamping is
 * idempotent: stamping an already-stamped sticker with the same hash
 * yields the same bytes, and stamping with a new hash replaces the
 * old EXIF cleanly. Throws a structured 'service/invalid-request'
 * KernelError for a non-WebP input, a hash that is not 64 hex
 * characters, a malformed chunk layout, or a WebP whose canvas size
 * cannot be determined when a VP8X header is needed.
 */
export const stampSoundSha256IntoWebP = (webp: Uint8Array, soundSha256Hex: string): Uint8Array => {
	if (!(webp instanceof Uint8Array) || !isWebPBuffer(webp)) {
		return invalid('sound sticker EXIF can only be written into a WebP image')
	}

	if (typeof soundSha256Hex !== 'string' || !/^[0-9a-f]{64}$/i.test(soundSha256Hex)) {
		return invalid('sound-sha256 must be a hex SHA-256 digest')
	}

	return writeWebpExif(webp, buildExifChunkData({ 'sound-sha256': soundSha256Hex.toLowerCase() }))
}

// ---- Convenience sender ------------------------------------------------------------

export interface SoundStickerOptions {
	/** Duration of the audio in seconds, forwarded to the nested audio descriptor when present. */
	seconds?: number
	/** Forward as `ptt` on the nested audio; also selects the 'ptt' upload media type. */
	ptt?: boolean
	/** Cap on the audio duration in seconds; an explicit `seconds` above it is rejected before any upload. */
	maxSeconds?: number
	/** JIDs to mention via the sticker's contextInfo. */
	mentions?: string[]
}

/** The uploaded-media descriptor a host upload answers with — the shape MediaService.uploadMedia returns. */
export interface SoundStickerUploadedMedia {
	url: string
	fileSha256: Uint8Array
	fileEncSha256?: Uint8Array
	mediaKey?: Uint8Array
	directPath?: string
	mediaKeyTimestamp?: number
}

/** Options a single upload through the port may carry (D-1768-A). */
export interface SoundStickerUploadOptions {
	/** Upload through the recorded newsletter media paths (channel targets). */
	newsletter?: boolean
}

/**
 * Upload port: uploads raw bytes under a media type ('sticker' for
 * the stamped WebP, 'audio' or 'ptt' for the sound) and answers the
 * uploaded-media descriptor. Hosts wire this to their media upload;
 * the port is the boundary because upload transport belongs to the
 * host's media service, not to this pure pipeline. The third
 * argument is optional and backwards-compatible: ports that ignore
 * it keep working for chat targets unchanged.
 */
export type SoundStickerUploadPort = (
	bytes: Uint8Array,
	mediaType: MediaType,
	options?: SoundStickerUploadOptions
) => Promise<SoundStickerUploadedMedia>

export interface BuiltSoundSticker {
	content: ContentInput
	protoBytes: Uint8Array
	soundSha256: string
	sticker: StickerInput
	audio: AudioInput
}

interface ResolvedSoundStickerOptions {
	seconds?: number
	ptt?: boolean
	maxSeconds?: number
	mentions?: string[]
}

const resolveSoundStickerOptions = (input?: SoundStickerOptions): ResolvedSoundStickerOptions => {
	if (input === undefined) {
		return {}
	}

	if (!isRecord(input)) {
		return invalid('sound sticker options must be an object when present')
	}

	const record = input as Record<string, unknown>
	const resolved: ResolvedSoundStickerOptions = {}
	const seconds = record['seconds']
	if (seconds !== undefined) {
		if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
			return invalid('stickerAudio.seconds must be a non-negative finite number')
		}

		resolved.seconds = seconds as number
	}

	const ptt = record['ptt']
	if (ptt !== undefined) {
		if (typeof ptt !== 'boolean') {
			return invalid('stickerAudio.ptt must be a boolean')
		}

		resolved.ptt = ptt as boolean
	}

	const maxSeconds = record['maxSeconds']
	if (maxSeconds !== undefined) {
		if (typeof maxSeconds !== 'number' || !Number.isFinite(maxSeconds) || maxSeconds <= 0) {
			return invalid('stickerAudio.maxSeconds must be a positive finite number')
		}

		resolved.maxSeconds = maxSeconds as number
	}

	if (resolved.maxSeconds !== undefined && resolved.seconds !== undefined && resolved.seconds > resolved.maxSeconds) {
		return invalid(
			`stickerAudio.seconds (${resolved.seconds}) exceeds stickerAudio.maxSeconds (${resolved.maxSeconds})`
		)
	}

	const mentions = record['mentions']
	if (mentions !== undefined) {
		if (!Array.isArray(mentions) || mentions.length > MAX_MENTIONS) {
			return invalid('stickerAudio.mentions must be an array of JID strings')
		}

		// HB-1004 addendum 31: snapshot before validating, as
		// on the plain sticker surface — but only after the
		// HB-982 addendum 11 cap above, so an oversized list is
		// refused without being spread whole first.
		const snapshot: unknown[] = []
		for (let index = 0; index < mentions.length; index += 1) {
			snapshot.push(mentions[index])
		}

		if (snapshot.some((jid) => typeof jid !== 'string')) {
			return invalid('stickerAudio.mentions must be an array of JID strings')
		}

		resolved.mentions = snapshot as string[]
	}

	return resolved
}

const reqMediaBytes = (value: unknown, what: string, maxBytes: number): Uint8Array => {
	if (!(value instanceof Uint8Array) || value.length === 0) {
		return invalid(`a sound sticker requires ${what} as a non-empty Uint8Array`)
	}

	if (value.length > maxBytes) {
		return invalid(`a sound sticker's ${what} is capped at ${maxBytes} bytes`, { length: value.length })
	}

	// HB-1004 addendum 8: return a copy — the sound hash is
	// stamped before the upload await, so uploading the
	// caller's live audio buffer let a mid-upload mutation
	// make the uploaded audio disagree with its stamped hash.
	return new Uint8Array(value)
}

const validateUploadedMedia = (raw: unknown, what: string): SoundStickerUploadedMedia => {
	if (!isRecord(raw)) {
		return invalid(`the sound sticker upload port must answer a ${what} media descriptor object`)
	}

	// HB-1004 addendum 21: snapshot every field exactly once
	// (byte fields copied), then validate and use the snapshot,
	// as on the plain sticker surface.
	const record = raw as Record<string, unknown>
	const url = record['url']
	const fileSha256 = record['fileSha256']
	const fileEncSha256 = record['fileEncSha256']
	const mediaKey = record['mediaKey']
	const directPath = record['directPath']
	const mediaKeyTimestamp = record['mediaKeyTimestamp']
	// HB-1018 addendum 15: whitespace anywhere in the locator
	// is refused, not carried verbatim into the content.
	if (typeof url !== 'string' || url.length === 0 || CONTROL_OR_SPACE.test(url)) {
		return invalid(`the sound sticker upload port must answer a ${what} descriptor with a non-empty url`)
	}

	if (!(fileSha256 instanceof Uint8Array)) {
		return invalid(`the sound sticker upload port must answer a ${what} descriptor with fileSha256 bytes`)
	}

	const descriptor: SoundStickerUploadedMedia = {
		url,
		fileSha256: new Uint8Array(fileSha256)
	}
	if (fileEncSha256 !== undefined) {
		if (!(fileEncSha256 instanceof Uint8Array)) {
			return invalid(`the sound sticker upload port answered a ${what} descriptor with a non-byte fileEncSha256`)
		}

		descriptor.fileEncSha256 = new Uint8Array(fileEncSha256)
	}

	if (mediaKey !== undefined) {
		if (!(mediaKey instanceof Uint8Array)) {
			return invalid(`the sound sticker upload port answered a ${what} descriptor with a non-byte mediaKey`)
		}

		descriptor.mediaKey = new Uint8Array(mediaKey)
	}

	if (directPath !== undefined) {
		// HB-1021: same locator rule as the downloader.
		if (!isValidMediaDirectPath(directPath)) {
			return invalid(`the sound sticker upload port answered a ${what} descriptor with a malformed directPath`)
		}

		descriptor.directPath = directPath
	}

	if (mediaKeyTimestamp !== undefined) {
		if (typeof mediaKeyTimestamp !== 'number' || !Number.isFinite(mediaKeyTimestamp)) {
			return invalid(`the sound sticker upload port answered a ${what} descriptor with a non-finite mediaKeyTimestamp`)
		}

		descriptor.mediaKeyTimestamp = mediaKeyTimestamp
	}

	return descriptor
}
/**
 * Builds a sound sticker end to end, short of delivery: validates the
 * raw media and options, computes the audio SHA-256, stamps it into
 * the sticker WebP EXIF, uploads the stamped sticker ('sticker') and
 * the audio ('audio', or 'ptt' when the ptt option is set) through
 * the upload port in parallel, and assembles the stickerAudio content
 * through the shared proto encoder — so the returned protoBytes are
 * exactly what the sender path will deliver.
 */
export const buildSoundSticker = async (
	upload: SoundStickerUploadPort,
	stickerInput: unknown,
	audioInput: unknown,
	optionsInput?: SoundStickerOptions,
	uploadOptions?: SoundStickerUploadOptions
): Promise<BuiltSoundSticker> => {
	if (typeof upload !== 'function') {
		return fail('sound-sticker-no-upload', 'buildSoundSticker requires an upload port function')
	}

	const options = resolveSoundStickerOptions(optionsInput)
	const stickerBytes = reqMediaBytes(stickerInput, 'sticker', SOUND_STICKER_MAX_STICKER_BYTES)
	const audioBytes = reqMediaBytes(audioInput, 'audio', SOUND_STICKER_MAX_AUDIO_BYTES)
	if (!isWebPBuffer(stickerBytes)) {
		return invalid('stickerAudio.sticker must be a WebP image (the sound-sha256 EXIF is written into the WebP)')
	}

	const soundSha256 = computeSoundSha256(audioBytes)
	const stampedSticker = stampSoundSha256IntoWebP(stickerBytes, soundSha256)
	// HB-807 add. 1: the cap is re-checked AFTER the stamp —
	// reqMediaBytes only saw the source bytes, and the stamp adds
	// a fixed 136 bytes (VP8X header + EXIF chunk) when the source
	// carries neither, so an input within 136 bytes of the cap
	// was uploaded over it. Mirrors buildSticker's recheck.
	if (stampedSticker.length > SOUND_STICKER_MAX_STICKER_BYTES) {
		return invalid(`a sound sticker is capped at ${SOUND_STICKER_MAX_STICKER_BYTES} bytes`, { length: stampedSticker.length })
	}

	// HB-676 addendum 20: each upload start is wrapped so a
	// SYNCHRONOUS throw from the port becomes a rejection before
	// Promise.all is constructed — evaluating the argument array
	// bare meant a sync throw from the second upload left the
	// first upload's promise with no handler anywhere, and its
	// late rejection became an unhandled rejection. Adopting the
	// return with Promise.resolve also covers a port that answers
	// a plain value instead of a promise.
	const startUpload = (start: () => Promise<SoundStickerUploadedMedia>): Promise<unknown> => {
		try {
			return Promise.resolve(start())
		} catch (error) {
			return Promise.reject(error)
		}
	}

	let uploaded: [unknown, unknown]
	try {
		uploaded = await Promise.all([
			startUpload(() => upload(stampedSticker, 'sticker', uploadOptions)),
			startUpload(() => upload(audioBytes, options.ptt === true ? 'ptt' : 'audio', uploadOptions))
		])
	} catch (error) {
		return fail('sound-sticker-upload-failed', 'the sound sticker upload port failed', {
			reason: error instanceof Error ? error.message : String(error)
		})
	}

	const stickerUpload = validateUploadedMedia(uploaded[0], 'sticker')
	const audioUpload = validateUploadedMedia(uploaded[1], 'audio')
	const sticker: StickerInput = {
		url: stickerUpload.url,
		mimetype: 'image/webp',
		fileSha256: stickerUpload.fileSha256,
		...(stickerUpload.fileEncSha256 !== undefined ? { fileEncSha256: stickerUpload.fileEncSha256 } : {}),
		...(stickerUpload.mediaKey !== undefined ? { mediaKey: stickerUpload.mediaKey } : {}),
		...(stickerUpload.directPath !== undefined ? { directPath: stickerUpload.directPath } : {}),
		fileLength: stampedSticker.length,
		...(stickerUpload.mediaKeyTimestamp !== undefined ? { mediaKeyTimestamp: stickerUpload.mediaKeyTimestamp } : {}),
		isAnimated: true
	}
	const audio: AudioInput = {
		url: audioUpload.url,
		mimetype: 'audio/ogg; codecs=opus',
		fileSha256: audioUpload.fileSha256,
		...(audioUpload.fileEncSha256 !== undefined ? { fileEncSha256: audioUpload.fileEncSha256 } : {}),
		...(audioUpload.mediaKey !== undefined ? { mediaKey: audioUpload.mediaKey } : {}),
		...(audioUpload.directPath !== undefined ? { directPath: audioUpload.directPath } : {}),
		fileLength: audioBytes.length,
		...(audioUpload.mediaKeyTimestamp !== undefined ? { mediaKeyTimestamp: audioUpload.mediaKeyTimestamp } : {}),
		...(options.seconds !== undefined ? { seconds: options.seconds } : {}),
		...(options.ptt !== undefined ? { ptt: options.ptt } : {})
	}
	// HB-1004 addendum 50: content carries its own sticker/audio
	// copies — mutating the returned objects must not rewrite the
	// content the proto bytes were built from.
	const stickerAudio: StickerAudioInput = {
		sticker: { ...sticker },
		audio: { ...audio },
		soundSha256,
		...(options.mentions !== undefined && options.mentions.length > 0 ? { mentions: [...options.mentions] } : {})
	}
	const content: ContentInput = { stickerAudio }
	const protoBytes = buildMessageProto(content)
	return { content, protoBytes, soundSha256, sticker, audio }
}

/**
 * Convenience sender mirroring the recorded sendSoundSticker surface:
 * builds the sound sticker through buildSoundSticker and delivers it
 * through the sender port's normal content path.
 */
export const sendSoundSticker = async (
	sender: BuilderSender,
	jidInput: unknown,
	stickerInput: unknown,
	audioInput: unknown,
	upload: SoundStickerUploadPort,
	optionsInput?: SoundStickerOptions
): Promise<BuiltSoundSticker> => {
	// HB-1004 addendum 61: pin sender.send exactly once —
	// validating it and re-reading it for the call let a getter
	// flip to an unvalidated function (or throw raw).
	const send =
		sender !== null && sender !== undefined && typeof sender === 'object' ? sender.send : undefined
	if (typeof send !== 'function') {
		return fail('sound-sticker-no-sender', 'sendSoundSticker requires a sender port with a send() method')
	}

	if (typeof jidInput !== 'string' || jidInput.length === 0 || CONTROL_OR_SPACE.test(jidInput)) {
		return invalid('sendSoundSticker requires the target chat JID as a non-empty string')
	}

	// Channel parity (D-1768-A): a newsletter target uploads both
	// media through the newsletter paths; a chat target passes no
	// flag, exactly as before.
	const uploadOptions: SoundStickerUploadOptions | undefined =
		classifyAddress(jidInput as string) === 'newsletter' ? { newsletter: true } : undefined
	const built = await buildSoundSticker(upload, stickerInput, audioInput, optionsInput, uploadOptions)
	await send.call(sender, jidInput as string, built.content)
	return built
}
