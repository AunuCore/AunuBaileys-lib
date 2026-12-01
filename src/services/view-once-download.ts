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

/**
 * Downloads view-once media through an injected media port. One
 * instance, no module-level state.
 */
export class ViewOnceDownloader {
	constructor(private readonly download: ViewOnceDownloadPort) {
		if (typeof download !== 'function') {
			fail('view-once-invalid-options', 'ViewOnceDownloader requires a download port function')
		}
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

		const direct = mediaOf(message)
		if (direct !== undefined && isMarkedViewOnce(message, direct)) {
			return this.downloadMedia(message, direct)
		}

		if (quoted !== undefined) {
			const quotedMedia = mediaOf(quoted)
			if (quotedMedia !== undefined && isMarkedViewOnce(quoted, quotedMedia)) {
				return this.downloadMedia(quoted, quotedMedia)
			}
		}

		// HB-632 add. 1: a message whose envelope carries a valid
		// view-once version IS view-once — when its media slot is
		// malformed (mediaOf skipped it) or absent, the failure is
		// "no media", not "not view-once". Only a message (and
		// quoted message, when supplied) with media present and
		// NOTHING marked earns not-view-once.
		const marked =
			isEnvelopeMarkedViewOnce(message) || (quoted !== undefined && isEnvelopeMarkedViewOnce(quoted))
		if (
			!marked &&
			(direct !== undefined ||
				(quoted !== undefined && mediaOf(quoted) !== undefined) ||
				hasMediaSlot(message) ||
				(quoted !== undefined && hasMediaSlot(quoted)))
		) {
			fail('not-view-once', 'the message (and its quoted message, when supplied) is not marked view-once')
		}

		return fail('view-once-no-media', 'the message carries no image or video media to download')
	}

	private async downloadMedia(message: StoredMessage, found: ViewOnceMedia): Promise<ViewOnceDownloadResult> {
		const media = found.media
		if (!(media.mediaKey instanceof Uint8Array) || media.mediaKey.length === 0) {
			// The recorded clear error: the media key is gone, so the
			// media can never be decrypted — say so, do not guess.
			fail('view-once-key-missing', 'the view-once media key is gone, so this media can no longer be downloaded', {
				chatId: message.chatId,
				id: message.id
			})
		}

		if (typeof media.url !== 'string' && typeof media.directPath !== 'string') {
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
			...(typeof media.url === 'string' ? { url: media.url } : {}),
			...(typeof media.directPath === 'string' ? { directPath: media.directPath } : {})
		}
		const data = await this.download(request)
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

/** Recorded one-call surface: download a view-once message's media through a download port. */
export const downloadViewOnce = (download: ViewOnceDownloadPort, message: StoredMessage, quoted?: StoredMessage): Promise<ViewOnceDownloadResult> =>
	new ViewOnceDownloader(download).downloadViewOnce(message, quoted)
