import type { BuilderSender } from './message-builder.js';
import { type MediaType } from './media.js';
import { type AudioInput, type ContentInput, type StickerInput } from './message-proto.js';
/** Local bounds on the raw media the convenience accepts, matching the recorded sound-sticker limits. */
export declare const SOUND_STICKER_MAX_STICKER_BYTES: number;
export declare const SOUND_STICKER_MAX_AUDIO_BYTES: number;
/** Hex SHA-256 of the audio bytes — the value stamped into the sticker EXIF and recorded as soundSha256. */
export declare const computeSoundSha256: (audioBytes: Uint8Array) => string;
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
export declare const stampSoundSha256IntoWebP: (webp: Uint8Array, soundSha256Hex: string) => Uint8Array;
export interface SoundStickerOptions {
    /** Duration of the audio in seconds, forwarded to the nested audio descriptor when present. */
    seconds?: number;
    /** Forward as `ptt` on the nested audio; also selects the 'ptt' upload media type. */
    ptt?: boolean;
    /** Cap on the audio duration in seconds; an explicit `seconds` above it, or a probed audio duration above it, is rejected before any upload. */
    maxSeconds?: number;
    /** JIDs to mention via the sticker's contextInfo. */
    mentions?: string[];
    /** Bound on each host-port await (uploads, send) in ms; defaults to 120000 (HB-1043 addendum 11). */
    portTimeoutMs?: number;
}
/** The uploaded-media descriptor a host upload answers with — the shape MediaService.uploadMedia returns. */
export interface SoundStickerUploadedMedia {
    url: string;
    fileSha256: Uint8Array;
    fileEncSha256?: Uint8Array;
    mediaKey?: Uint8Array;
    directPath?: string;
    mediaKeyTimestamp?: number;
}
/** Options a single upload through the port may carry (D-1768-A). */
export interface SoundStickerUploadOptions {
    /** Upload through the recorded newsletter media paths (channel targets). */
    newsletter?: boolean;
    /**
     * Extra upload hosts the descriptor urls may name, beyond
     * the media host allowlist (HB-878 addendum 10): a host
     * whose upload lands on its own hosts names them here
     * explicitly; when present, each descriptor url's host
     * must be allowlisted or listed.
     */
    allowedUploadHosts?: string[];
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
export type SoundStickerUploadPort = (bytes: Uint8Array, mediaType: MediaType, options?: SoundStickerUploadOptions) => Promise<SoundStickerUploadedMedia>;
export interface BuiltSoundSticker {
    content: ContentInput;
    protoBytes: Uint8Array;
    soundSha256: string;
    sticker: StickerInput;
    audio: AudioInput;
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
export declare const buildSoundSticker: (upload: SoundStickerUploadPort, stickerInput: unknown, audioInput: unknown, optionsInput?: SoundStickerOptions, uploadOptions?: SoundStickerUploadOptions) => Promise<BuiltSoundSticker>;
/**
 * Convenience sender mirroring the recorded sendSoundSticker surface:
 * builds the sound sticker through buildSoundSticker and delivers it
 * through the sender port's normal content path.
 */
export declare const sendSoundSticker: (sender: BuilderSender, jidInput: unknown, stickerInput: unknown, audioInput: unknown, upload: SoundStickerUploadPort, optionsInput?: SoundStickerOptions) => Promise<BuiltSoundSticker>;
//# sourceMappingURL=sound-sticker.d.ts.map