import { type MediaType } from './media.js';
export interface InspectedMedia {
    mediaKey?: Uint8Array;
    directPath?: string;
    url?: string;
    mimetype?: string;
    fileSha256?: Uint8Array;
    fileEncSha256?: Uint8Array;
    fileLength?: number;
}
export interface InspectedLocation {
    degreesLatitude: number;
    degreesLongitude: number;
}
export type MediaDownloadUnavailableReason = 'message-absent' | 'view-once-unavailable' | 'missing-media' | 'missing-media-key' | 'missing-media-location' | 'missing-media-hash' | 'wrapper-cycle' | 'wrapper-too-deep';
export interface MediaDownloadInspection {
    status: 'ready' | 'unavailable';
    reason: 'ready' | MediaDownloadUnavailableReason;
    /** True when any layer of the wrapper chain marks the message view-once. */
    viewOnce: boolean;
    /**
     * True when the media node (or a wrapper layer) carries the
     * recorded context spoiler flag (D-1506-A: `contextInfo.isSpoiler`
     * on the media message, an object-level fact — its context field
     * number is recorded nowhere, so this is reported, not decoded
     * from bytes).
     */
    spoiler: boolean;
    /** Wrapper field names traversed, outermost first. */
    wrappers: string[];
    mediaType?: MediaType;
    media?: InspectedMedia;
    location?: InspectedLocation;
}
/**
 * The media type of a message-shaped value (D-1506-B): the same
 * wrapper descent and key classification the download inspection
 * uses, reporting only the type. Unclassifiable or malformed input
 * yields undefined; the walk is bounded and cycle-guarded exactly
 * like the inspection's.
 */
export declare const getMediaType: (input: unknown) => MediaType | undefined;
export declare const inspectMediaDownload: (input: unknown) => MediaDownloadInspection;
export interface ComputedVideoMetadata {
    /** Whole seconds for stamping (the exact duration rounded up, never understated), when a stampable duration computed. */
    seconds?: number;
    /** Exact duration in seconds from the container's timescale, when a stampable duration computed. */
    durationSeconds?: number;
    width: number;
    height: number;
}
export interface ComputedMediaMetadata {
    /** Whole seconds for stamping, when a duration computed. */
    seconds?: number;
    /** Exact duration in seconds, when a duration computed. */
    durationSeconds?: number;
    width?: number;
    height?: number;
}
/**
 * The duration of an audio buffer in seconds, computed
 * in-library (HB-1073): MP3 by frame walk, AMR-NB/WB
 * by frame sizes, MP4/M4A by mvhd, Ogg/Opus by its
 * granule-agreed sample count. Undefined when the
 * bytes carry no computable duration, or when the
 * duration's whole-second stamp leaves the encoder's
 * uint32 domain (HB-1073 addendum 1).
 */
export declare const computeAudioDurationSeconds: (input: unknown) => number | undefined;
/**
 * MP4 video metadata computed in-library (HB-1073):
 * the mvhd duration and the video track's tkhd
 * dimensions — the facts a video builder stamps as
 * seconds/width/height. Undefined when the bytes
 * carry no usable moov or no dimensioned track.
 * HB-1073 addendum 14: a duration that is absent or
 * leaves the uint32 stamp domain is omitted (the
 * addendum 1 discipline), never a reason to discard
 * dimensions the same bytes prove — the two
 * exported metadata answers must agree.
 */
export declare const computeVideoMetadata: (input: unknown) => ComputedVideoMetadata | undefined;
export declare const jpegFrameDimensions: (input: unknown) => {
    width: number;
    height: number;
} | undefined;
/**
 * fix2119 (HB-1073 addendum 29): the dimensions a PNG IHDR
 * chunk proves — the 8-byte signature, then the first chunk
 * must be a 13-byte IHDR whose width/height are u32BE. PNG
 * was sniffed and its mimetype judged, but the IHDR was
 * never read, so absent dimensions stamped nothing and a
 * claim the bytes refuted stamped verbatim. Width/height
 * must be positive and within the PNG domain (at most
 * 2^31-1, inside the uint32 stamp domain the JPEG/WebP
 * judgements share); anything else proves nothing and
 * leaves caller claims standing, like a frame-less JPEG.
 */
export declare const pngImageDimensions: (input: unknown) => {
    width: number;
    height: number;
} | undefined;
/**
 * fix2120 (HB-1073 addendum 30): the dimensions a GIF
 * logical screen descriptor proves — the GIF87a/GIF89a
 * header, then canvas width/height as u16LE. GIF bytes
 * were not sniffed at all, so neither a wrong mimetype
 * claim nor a refuted dimension claim was ever judged.
 * A zero canvas dimension proves nothing.
 */
export declare const gifImageDimensions: (input: unknown) => {
    width: number;
    height: number;
} | undefined;
/**
 * HB-957 addendum 8 (fix1699): the container the held
 * bytes prove, with the base mimetypes that name it.
 * Only proof-grade signatures answer — the image
 * magics and the JPEG frame walk, the MP4 ftyp box,
 * the Ogg capture pattern, the AMR headers, and an
 * MP3 stream whose frame walk computes a duration.
 * Bytes proving no container answer undefined and
 * leave the caller's mimetype claim standing, exactly
 * as uncomputable dimensions do.
 */
export declare const sniffMediaContainer: (input: unknown) => {
    container: string;
    mimetypes: readonly string[];
} | undefined;
export declare const computeMediaMetadata: (input: unknown) => ComputedMediaMetadata;
//# sourceMappingURL=media-inspect.d.ts.map