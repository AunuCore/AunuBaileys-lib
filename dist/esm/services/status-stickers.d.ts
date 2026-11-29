import type { MessageKeyInput } from './message-proto.js';
export declare const STICKER_CONSTRUCTOR_DEFERRED_REASON = "wire shape not recorded in recon-1481 (family D-1481-E); encoding would require inventing wire fields";
export declare const MUSIC_ALLOWLIST_DEFERRED_REASON = "default music host allowlist contents not recorded in recon-1481 (family D-1481-E); the check is fail-closed without a caller-supplied allowlist";
/** Bounded collections (invariant A): a caller-supplied allowlist carries an explicit cap like every other list in the tree. */
export declare const MAX_MUSIC_ALLOWED_HOSTS = 64;
export type StickerConstructorKind = 'music-message' | 'music-sticker' | 'channel-sticker' | 'link-sticker' | 'location-sticker' | 'message-sticker';
export interface DeferredStickerConstructor {
    kind: StickerConstructorKind;
    status: 'deferred';
    reason: string;
}
/** Every deferred constructor in this family, one entry per constructor — never lumped into a single family-wide entry. */
export declare const listDeferredStickerConstructors: () => DeferredStickerConstructor[];
export declare const isDeferredStickerConstructor: (kind: string) => boolean;
/** Validate and normalise a caller-supplied allowlist: 1..MAX entries of plain hostnames, deduplicated. */
export declare const buildMusicAllowlist: (hosts: readonly string[]) => readonly string[];
/**
 * Parse a music url first and return the hostname a fetch/render
 * would actually reach. Only https, no embedded credentials: the
 * allowlist decision is made on this parsed hostname, never on the
 * raw string (a string can end in an allowlisted suffix while its
 * parse reaches a different host entirely).
 */
export declare const parseMusicUrlHost: (rawUrl: unknown) => string;
/**
 * The recorded allowlist check. Fail-closed: the default allowlist
 * contents are not recorded, so with no caller-supplied allowlist no
 * host is allowed. A malformed url is simply not allowed (this is a
 * predicate); callers that need the reason use parseMusicUrlHost.
 * Matching is exact hostname or a subdomain of an allowlist entry —
 * 'evil-example.test' does not match the entry 'example.test'.
 */
export declare const isMusicHostAllowed: (rawUrl: unknown, allowedHosts?: readonly string[]) => boolean;
export interface MusicTrackInput {
    title: string;
    artist?: string;
    url: string;
    durationSeconds?: number;
}
export interface MusicMessageOptions {
    allowedHosts?: readonly string[];
}
export interface MusicStickerInput {
    stickerRef: string;
    music: MusicTrackInput;
}
export interface ChannelStickerInput {
    stickerRef: string;
    channelId: string;
}
export interface LinkStickerInput {
    stickerRef: string;
    url: string;
}
export interface LocationStickerInput {
    stickerRef: string;
    latitude: number;
    longitude: number;
    name?: string;
}
export interface MessageStickerInput {
    stickerRef: string;
    messageKey: MessageKeyInput;
}
export declare const buildMusicMessage: (input: MusicTrackInput, options?: MusicMessageOptions) => never;
export declare const buildMusicSticker: (input: MusicStickerInput, options?: MusicMessageOptions) => never;
export declare const buildChannelSticker: (input: ChannelStickerInput) => never;
export declare const buildLinkSticker: (input: LinkStickerInput) => never;
export declare const buildLocationSticker: (input: LocationStickerInput) => never;
export declare const buildMessageSticker: (input: MessageStickerInput) => never;
//# sourceMappingURL=status-stickers.d.ts.map