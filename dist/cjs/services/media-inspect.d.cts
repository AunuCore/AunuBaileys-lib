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
//# sourceMappingURL=media-inspect.d.ts.map