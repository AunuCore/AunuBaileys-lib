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
//# sourceMappingURL=pdo-resend.d.ts.map