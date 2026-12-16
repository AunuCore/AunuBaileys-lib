export interface PdoResendKey {
    remoteJid?: string;
    id: string;
    fromMe: boolean;
    participant?: string;
}
export interface PdoResendKeyInput {
    /** Id of the message being resent. */
    targetId: string;
    /** Chat the message belongs to, in the caller's form. */
    targetRemoteJid?: string;
    /** Alternate form of the chat, when known (else resolved). */
    altRemoteJid?: string;
    /** Participant the message is attributed to, when any. */
    targetParticipant?: string;
    /** Alternate form of the participant, when known (else resolved). */
    altParticipant?: string;
    /** Participant named by the quoted context — the direction fallback (D-1715-B). */
    fallbackParticipant?: string;
    /** Direction when the caller knows it; omit when uncertain. */
    targetFromMe?: boolean;
    /** The account's own identities (phone-number and LID forms), for the direction computation. */
    ownJids?: readonly (string | undefined)[];
    /** Resolve the alternate form of a JID when the caller did not supply it. */
    resolveAltJid?: (jid: string) => string | undefined;
}
/**
 * Enumerate the candidate keys for one PDO resend lookup, per the
 * recorded facts in the module header. Throws a structured
 * 'pdo-resend/invalid-input' when the target id is missing — an id is
 * the one field no candidate can be formed without.
 */
export declare const buildPdoResendKeys: (input: PdoResendKeyInput) => PdoResendKey[];
/**
 * Oldest message a placeholder-resend request may name, in
 * seconds (HB-1063 recorded constant: fourteen days). A
 * request naming an older message is skipped — the primary
 * no longer holds a resendable copy at that age, and asking
 * only burns the peer-data budget.
 */
export declare const PDO_MAX_AGE_SECONDS: number;
/**
 * Whether a message of the given age may still be named by
 * a PDO resend request (HB-1063). Both readings are epoch
 * seconds; a non-finite or negative timestamp proves no
 * age and answers false, so an undatable message is never
 * requested. A future-dated message (clock skew) is not
 * older than the bound and stays requestable.
 */
export declare const isPdoMessageWithinAge: (messageTimestampSeconds: number, nowSeconds: number) => boolean;
/**
 * Whether a PDO response arrived from the account's own
 * primary device (HB-1063 trust rule): the sender must be
 * one of the own identities (same user, same server) with
 * no companion device suffix — device absent or 0. A
 * response from any other sender, including an own
 * companion device, is not trusted with placeholder
 * content. A malformed sender is simply not primary.
 */
export declare const isPdoResponseFromPrimary: (responseFrom: string, ownJids?: readonly (string | undefined)[]) => boolean;
/**
 * Correlate a PDO response's request id to the message key
 * its request named (HB-1063). The pending map is the
 * caller's outstanding-request table; a malformed request
 * id correlates to nothing.
 */
export declare const correlatePdoResponse: (requestId: string, pending: ReadonlyMap<string, PdoResendKey>) => PdoResendKey | undefined;
export type PdoUnrecoverableReason = 'empty-response' | 'decode-failed' | 'unknown-request';
export type PdoResponseVerdict = {
    kind: 'accepted';
    key: PdoResendKey;
    payloadBytes: Uint8Array;
} | {
    kind: 'ignored';
    reason: 'non-primary';
} | {
    kind: 'unrecoverable';
    reason: PdoUnrecoverableReason;
    key?: PdoResendKey;
};
export interface PdoResponseInput {
    /** Sender JID the response stanza carried. */
    responseFrom: string;
    /** The account's own identities (phone-number and LID forms). */
    ownJids?: readonly (string | undefined)[];
    /** Request id the response carries, correlating it to a pending request. */
    requestId: string;
    /** Outstanding requests by request id. */
    pending: ReadonlyMap<string, PdoResendKey>;
    /** Decoded response payload bytes, when the response carried any. */
    payloadBytes?: Uint8Array;
    /** True when the response payload failed to decode. */
    decodeFailed?: boolean;
}
/**
 * Classify one PDO placeholder-resend response (HB-1063):
 * a non-primary sender is ignored outright; a primary
 * response that correlates to no pending request, arrives
 * empty, or failed to decode is unrecoverable with its
 * reason (the caller surfaces it as 'messages.unrecoverable'
 * and settles the placeholder); anything else is accepted
 * with a copy of its payload bytes.
 */
export declare const classifyPdoResponse: (input: PdoResponseInput) => PdoResponseVerdict;
/** The 'messages.unrecoverable' event payload for one unrecoverable verdict (HB-1063). */
export interface PdoUnrecoverableEvent {
    key?: PdoResendKey;
    reason: PdoUnrecoverableReason;
    requestId?: string;
}
/**
 * Build the 'messages.unrecoverable' payload an
 * unrecoverable verdict surfaces as, so the placeholder's
 * host-visible fate carries the reason it died with.
 */
export declare const buildPdoUnrecoverableEvent: (verdict: PdoResponseVerdict, requestId?: string) => PdoUnrecoverableEvent;
//# sourceMappingURL=pdo-resend.d.ts.map