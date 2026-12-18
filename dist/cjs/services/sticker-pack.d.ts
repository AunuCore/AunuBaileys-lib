import { type UploadResult } from './media.js';
import type { StickerPackInput } from './message-proto.js';
/** Recorded pack limits (donor builder facts). */
export declare const STICKER_PACK_MAX_STICKERS = 60;
export declare const STICKER_PACK_MAX_STICKER_BYTES: number;
export declare const STICKER_PACK_MAX_COVER_BYTES: number;
/** Thumbnail preview cap, the encoder's thumbnail domain (HB-982 addendum 81). */
export declare const STICKER_PACK_MAX_THUMBNAIL_BYTES: number;
export interface StickerPackStickerSource {
    /** Ready WebP bytes, or source bytes for the host conversion port. */
    bytes: Uint8Array;
    emojis?: string[];
}
export interface StickerPackBuildRequest {
    name: string;
    publisher: string;
    /** Pack id; generated when absent (the donor shape). */
    stickerPackId?: string;
    packDescription?: string;
    caption?: string;
    stickers: StickerPackStickerSource[];
    /** Tray icon source bytes (WebP, or convertible via the host port). */
    cover: Uint8Array;
}
/** Host conversion port: non-WebP source bytes to WebP bytes. */
export type StickerPackConvertPort = (bytes: Uint8Array) => Promise<Uint8Array>;
/** Host thumbnail port: tray icon bytes to a JPEG thumbnail plus its dimensions. */
export type StickerPackThumbnailPort = (cover: Uint8Array) => Promise<{
    bytes: Uint8Array;
    height: number;
    width: number;
}>;
export interface StickerPackUploadPort {
    uploadMedia(bytes: Uint8Array, options: {
        mediaType: 'sticker-pack' | 'thumbnail-sticker-pack';
        mediaKey?: Uint8Array;
    }): Promise<UploadResult>;
}
export interface StickerPackBuildPorts {
    upload: StickerPackUploadPort;
    convert?: StickerPackConvertPort;
    thumbnail?: StickerPackThumbnailPort;
    /** Clock for mediaKeyTimestamp (seconds); defaults to the wall clock. */
    nowSeconds?: () => number;
    /** Bound on one host-port await (HB-1043 addendum 47); defaults to 120 s. */
    portTimeoutMs?: number;
}
/**
 * Bundle named entries into a stored-method (uncompressed)
 * ZIP — the recorded pack container. Entry order is the
 * caller's; timestamps are pinned to the DOS epoch so the
 * bundle is byte-stable for identical inputs. HB-982
 * addendum 170: names, entry counts and offsets are
 * judged against the uint16/uint32 header domains — an
 * over-domain value used to wrap into a corrupt header.
 */
export declare const buildStoredZip: (entries: readonly {
    name: string;
    bytes: Uint8Array;
}[]) => Uint8Array;
/**
 * Build and upload a sticker pack, returning the content
 * input ready to send. Stickers that fail validation or
 * conversion are skipped (the donor shape); a pack with
 * no surviving sticker refuses. The tray icon is
 * required and capped; its thumbnail uploads under the
 * pack's media key when the host supplies the port.
 */
export declare const buildStickerPack: (request: StickerPackBuildRequest, ports: StickerPackBuildPorts) => Promise<StickerPackInput>;
//# sourceMappingURL=sticker-pack.d.ts.map