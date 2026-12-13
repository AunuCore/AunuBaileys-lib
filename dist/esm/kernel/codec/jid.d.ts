/** Addressing domains for the compact JID wire form. */
export declare const JID_DOMAIN: Readonly<{
    readonly WHATSAPP: 0;
    readonly LID: 1;
    readonly HOSTED: 128;
    readonly HOSTED_LID: 129;
}>;
export interface ParsedJid {
    user: string;
    server: string;
    /** Device index, present only when the string form carries one. */
    device?: number;
    /** Wire domain type byte for the compact form. */
    domainType: number;
}
/** Server implied by a wire domain type byte; unknown types fall back to the default user server. */
export declare const serverForDomainType: (domainType: number) => string;
/** Parse a JID string. Returns undefined when the string is not JID-shaped. */
export declare const parseJid: (value: string) => ParsedJid | undefined;
/** Build the canonical string form of a JID. */
export declare const formatJid: (user: string, server: string, device?: number) => string;
/** True when the value parses as a JID. */
export declare const isJid: (value: string) => boolean;
/** The server named by a bare server address ('@s.whatsapp.net' → 's.whatsapp.net'), or undefined when the value is not one. */
export declare const parseServerAddress: (value: string) => string | undefined;
//# sourceMappingURL=jid.d.ts.map