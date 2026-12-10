export interface ExternalAdReplyOptions {
    title?: string;
    body?: string;
    thumbnailUrl?: string;
    sourceUrl?: string;
    mediaType?: number;
    renderLargerThumbnail?: boolean;
    showAdAttribution?: boolean;
}
export interface ExternalAdReplyContext {
    contextInfo: {
        externalAdReply: ExternalAdReplyOptions;
    };
}
/**
 * Build the recorded ad reply context object from caller options.
 * Only the fields the caller actually supplied are carried — the
 * builder never defaults a field the caller did not ask for — and
 * an options object with no field at all is refused, because an
 * empty ad reply card is a caller bug, not a card.
 */
export declare const buildExternalAdReplyContext: (options: ExternalAdReplyOptions) => ExternalAdReplyContext;
//# sourceMappingURL=external-ad-reply.d.ts.map