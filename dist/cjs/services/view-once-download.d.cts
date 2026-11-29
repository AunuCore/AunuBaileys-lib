import type { DownloadRequest } from './media.js';
import type { StoredMessage } from './messages.js';
/** Download port: the caller wires MediaService.downloadMedia. */
export type ViewOnceDownloadPort = (request: DownloadRequest) => Promise<Uint8Array>;
export interface ViewOnceDownloadResult {
    type: 'image' | 'video';
    data: Uint8Array;
    caption?: string;
}
/**
 * Downloads view-once media through an injected media port. One
 * instance, no module-level state.
 */
export declare class ViewOnceDownloader {
    private readonly download;
    constructor(download: ViewOnceDownloadPort);
    /**
     * Download the media of a view-once message. Pass `quoted` (the
     * message the given message replies to, resolved by the caller
     * from its store) to download through a reply: when the given
     * message itself carries no view-once media, the quoted message
     * is tried instead.
     */
    downloadViewOnce(message: StoredMessage, quoted?: StoredMessage): Promise<ViewOnceDownloadResult>;
    private downloadMedia;
}
/** Recorded one-call surface: download a view-once message's media through a download port. */
export declare const downloadViewOnce: (download: ViewOnceDownloadPort, message: StoredMessage, quoted?: StoredMessage) => Promise<ViewOnceDownloadResult>;
//# sourceMappingURL=view-once-download.d.ts.map