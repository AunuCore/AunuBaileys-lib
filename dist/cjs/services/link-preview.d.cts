import { type ContentInput } from './message-proto.js';
export interface SocialPreviewDeferred {
    kind: 'videoEndCard';
    reason: string;
}
export interface SocialPreviewInput {
    text: string;
    url: string;
    title?: string;
    description?: string;
    jpegThumbnail?: Uint8Array;
    /** Recorded-by-name facet; shape unrecorded — see the module header. Any non-null value is reported deferred. */
    videoEndCard?: unknown;
}
export interface SocialPreviewResult {
    content: ContentInput;
    protoBytes: Uint8Array;
    deferred: SocialPreviewDeferred[];
}
/**
 * Build a social link preview as an extended-text content value: the
 * URL becomes the shape's matchedText, the recorded preview fields
 * map one to one, and a supplied videoEndCard is reported deferred.
 */
export declare const buildSocialPreview: (input: SocialPreviewInput) => SocialPreviewResult;
//# sourceMappingURL=link-preview.d.ts.map