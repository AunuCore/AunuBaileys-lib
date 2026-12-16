import type { BuilderSender } from './message-builder.js';
import { type MediaType } from './media.js';
import { type ContentInput, type StickerInput } from './message-proto.js';
import { type StickerExifData } from './sticker-exif.js';
/** Cap on the raw sticker bytes the helper accepts, matching the recorded sound-sticker sticker cap. */
export declare const STICKER_MAX_BYTES: number;
/** The metadata the helper reads out of a sticker WebP's own bytes. */
export interface StickerWebpInfo {
    width: number;
    height: number;
    isAnimated: boolean;
}
/**
 * Probes raw sticker bytes: the input must be a WebP image whose
 * canvas size can be determined from its headers. Throws a structured
 * 'service/invalid-request' KernelError for a non-WebP input, an
 * oversize buffer, a malformed chunk layout, or a WebP with no
 * readable canvas.
 */
export declare const inspectStickerWebp: (input: unknown) => StickerWebpInfo;
export interface BuildStickerOptions {
    /** Pack metadata stamped into the WebP EXIF before upload (D-1100-A). */
    pack?: StickerExifData;
    /** Forward as `isAvatar` on the sticker message. */
    isAvatar?: boolean;
    /** Forward as `isLottie` on the sticker message (D-1076-A). */
    isLottie?: boolean;
    /** JIDs to mention via the sticker's contextInfo. */
    mentions?: string[];
    /** Bound on each host-port await (upload, send) in ms; defaults to 120000 (HB-1043 addendum 11). */
    portTimeoutMs?: number;
}
/** The uploaded-media descriptor a host upload answers with — the shape MediaService.uploadMedia returns. */
export interface StickerUploadedMedia {
    url: string;
    fileSha256: Uint8Array;
    fileEncSha256?: Uint8Array;
    mediaKey?: Uint8Array;
    directPath?: string;
    mediaKeyTimestamp?: number;
}
/** Options a single upload through the port may carry (D-1768-A). */
export interface StickerUploadOptions {
    /** Upload through the recorded newsletter media paths (channel targets). */
    newsletter?: boolean;
    /**
     * Extra upload hosts the descriptor url may name, beyond
     * the media host allowlist (HB-878 addendum 10): a host
     * whose upload lands on its own hosts names them here
     * explicitly; when present, the descriptor url's host
     * must be allowlisted or listed.
     */
    allowedUploadHosts?: string[];
}
/**
 * Upload port: uploads raw bytes under a media type ('sticker' for
 * the prepared WebP) and answers the uploaded-media descriptor. Hosts
 * wire this to their media upload; the port is the boundary because
 * upload transport belongs to the host's media service. The third
 * argument is optional and backwards-compatible: ports that ignore
 * it keep working for chat targets unchanged.
 */
export type StickerBytesUploadPort = (bytes: Uint8Array, mediaType: MediaType, options?: StickerUploadOptions) => Promise<StickerUploadedMedia>;
export interface BuiltSticker {
    content: ContentInput;
    protoBytes: Uint8Array;
    sticker: StickerInput;
    info: StickerWebpInfo;
    /** The exact bytes that were uploaded (EXIF-stamped when pack metadata was supplied). */
    bytes: Uint8Array;
}
/**
 * Builds a plain sticker end to end, short of delivery: validates and
 * probes the raw WebP, stamps the pack metadata into its EXIF when
 * the pack option is set, uploads the prepared bytes ('sticker')
 * through the upload port, and assembles the sticker content through
 * the shared proto encoder with the probed width/height/isAnimated
 * stamped on it.
 */
export declare const buildSticker: (upload: StickerBytesUploadPort, bytesInput: unknown, optionsInput?: BuildStickerOptions, uploadOptions?: StickerUploadOptions) => Promise<BuiltSticker>;
/**
 * Convenience sender mirroring the recorded sendSticker surface:
 * builds the sticker through buildSticker and delivers it through
 * the sender port's normal content path.
 */
export declare const sendSticker: (sender: BuilderSender, jidInput: unknown, bytesInput: unknown, upload: StickerBytesUploadPort, optionsInput?: BuildStickerOptions) => Promise<BuiltSticker>;
//# sourceMappingURL=sticker.d.ts.map