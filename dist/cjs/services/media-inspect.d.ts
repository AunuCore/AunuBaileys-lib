import type { MediaType } from './media.js';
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
export type MediaDownloadUnavailableReason = 'message-absent' | 'view-once-unavailable' | 'missing-media' | 'missing-media-key' | 'missing-media-location' | 'wrapper-cycle' | 'wrapper-too-deep';
export interface MediaDownloadInspection {
    status: 'ready' | 'unavailable';
    reason: 'ready' | MediaDownloadUnavailableReason;
    /** True when any layer of the wrapper chain marks the message view-once. */
    viewOnce: boolean;
    /** Wrapper field names traversed, outermost first. */
    wrappers: string[];
    mediaType?: MediaType;
    media?: InspectedMedia;
    location?: InspectedLocation;
}
export declare const inspectMediaDownload: (input: unknown) => MediaDownloadInspection;
//# sourceMappingURL=media-inspect.d.ts.map