/** The recorded sticker metadata document (D-1100-A), in caller-side shape. */
export interface StickerExifData {
    /** Pack identifier, written as "sticker-pack-id". */
    packId?: string;
    /** Pack display name, written as "sticker-pack-name". */
    packName?: string;
    /** Pack publisher, written as "sticker-pack-publisher". */
    packPublisher?: string;
    /** Emoji strings associated with the sticker, written as "emojis". */
    emojis?: string[];
    /** Hex SHA-256 linking a sound sticker to its audio, written as "sound-sha256". */
    soundSha256?: string;
}
/** RIFF/WEBP magic check: 'RIFF' at 0 and 'WEBP' at 8, at least the 12-byte header. */
export declare const isWebPBuffer: (bytes: Uint8Array) => boolean;
export declare const readU32LE: (bytes: Uint8Array, offset: number) => number;
export declare const writeU32LE: (bytes: Uint8Array, offset: number, value: number) => void;
/** Writes a value into `length` little-endian bytes (the VP8X canvas fields are 3 bytes each). */
export declare const writeUIntLE: (bytes: Uint8Array, offset: number, value: number, length: number) => void;
export declare const fourCCAt: (bytes: Uint8Array, offset: number) => string;
export interface WebpChunk {
    fourCC: string;
    data: Uint8Array;
}
/**
 * Splits a WebP into its chunks (data slices are copies). Throws a
 * structured error when a chunk's declared size overruns the file —
 * the writer-side behaviour; readers use their own guarded walk.
 */
export declare const readWebpChunks: (webpInput: Uint8Array) => WebpChunk[];
/**
 * Canvas size of a WebP: from the VP8X header when the file is
 * extended, otherwise from the image chunk itself ('VP8 ' lossy or
 * 'VP8L' lossless). Undefined when no size can be determined.
 */
export declare const webpCanvasSize: (webp: Uint8Array) => {
    width: number;
    height: number;
} | undefined;
/**
 * Whether a WebP is animated, detected from the file itself: the
 * VP8X animation flag (0x02) or the presence of an ANIM chunk — the
 * same recorded detection the photo-reactions surface uses. Non-WebP
 * input is simply not animated (false, never a throw).
 */
export declare const webpIsAnimated: (webp: Uint8Array) => boolean;
/**
 * Wraps a JSON document in the recorded EXIF payload shape: a
 * little-endian TIFF header with a single IFD entry (tag 0x5741,
 * type 7 = undefined byte blob) whose value is the JSON text, stored
 * right after the IFD at offset 26. Byte layout: 'II', u16LE 0x2a,
 * u32LE IFD0 offset 8, u16LE entry count 1, then the 12-byte entry
 * (tag, type, value length, value offset 26), u32LE next-IFD 0,
 * payload.
 */
export declare const buildExifChunkData: (document: Record<string, unknown>) => Uint8Array;
/**
 * Builds the EXIF chunk data for a sticker metadata document
 * (D-1100-A). Only the recorded keys are written, in recorded order;
 * at least one field must be present. A supplied soundSha256 must be
 * 64 hex characters and is normalised to lowercase.
 */
export declare const buildStickerExifPayload: (input: unknown) => Uint8Array;
/**
 * Writes EXIF chunk data into a WebP. Any existing EXIF chunk is
 * replaced, the VP8X EXIF flag (0x08) is set — a VP8X header is
 * synthesised for plain VP8/VP8L files — and the RIFF size is
 * rebuilt. The write is idempotent: writing the same EXIF twice
 * yields the same bytes. Throws a structured 'service/invalid-request'
 * KernelError for a non-WebP input, a malformed chunk layout, or a
 * WebP whose canvas size cannot be determined when a VP8X header is
 * needed.
 */
export declare const writeWebpExif: (webp: Uint8Array, exif: Uint8Array) => Uint8Array;
/** Writes a sticker metadata document (D-1100-A) into a WebP as its EXIF chunk. */
export declare const writeStickerExifToWebP: (webp: Uint8Array, data: StickerExifData) => Uint8Array;
/** The raw EXIF chunk payload of a WebP, or undefined when absent or malformed. Never throws. */
export declare const readWebpExifData: (webp: Uint8Array) => Uint8Array | undefined;
/**
 * Reads the recorded sticker metadata document (D-1100-A) out of a
 * WebP's EXIF. Receive-side: never throws; a sticker without EXIF,
 * with a malformed EXIF, or with none of the recorded keys reads as
 * undefined. Individual fields are shape-guarded — a field of the
 * wrong type is dropped, not trusted.
 */
export declare const readStickerExifFromWebP: (webp: Uint8Array) => StickerExifData | undefined;
/**
 * The "sound-sha256" a received sticker carries in its EXIF — the
 * hash the receiving side pairs with the sound of a sound sticker.
 * Undefined when the sticker carries none. Never throws.
 */
export declare const readSoundSha256FromWebP: (webp: Uint8Array) => string | undefined;
//# sourceMappingURL=sticker-exif.d.ts.map