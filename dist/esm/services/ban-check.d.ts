/** E.164-style bounds for a bare phone number: 7..15 digits. */
export declare const MIN_BAN_CHECK_DIGITS = 7;
export declare const MAX_BAN_CHECK_DIGITS = 15;
/**
 * Normalises a caller-supplied number to bare digits: strips a leading
 * `+`, spaces, dashes and parentheses, and accepts a JID-shaped input
 * by taking the user part before `@` and dropping any `:device`
 * suffix. Anything that does not reduce to 7..15 digits is rejected
 * structurally — never silently truncated or padded.
 */
export declare const normalizeBanCheckNumber: (input: unknown) => string;
/** The provider port's answer contract (this tree's own contract, not a recorded wire shape). */
export interface BanCheckProviderResult {
    banned: boolean;
    /** Free-text detail from the provider, surfaced verbatim when present. */
    detail?: string;
}
/**
 * Provider port: given a normalised number, answer its ban status.
 * Implementations talk to whatever external API the host has chosen;
 * this module records no endpoint of its own.
 */
export type BanCheckProvider = (number: string) => Promise<BanCheckProviderResult>;
export interface BanCheckResult {
    /** The normalised number that was checked. */
    number: string;
    banned: boolean;
    detail?: string;
    /** Epoch milliseconds when this module produced the result. */
    checkedAt: number;
    /**
     * Always false: per the recorded description the answer comes from
     * an external API and is not an official confirmation of status.
     */
    official: false;
}
/** Ban status checker with an injectable provider port. One instance, no module-level state. */
export declare class BanChecker {
    private readonly provider?;
    constructor(provider?: BanCheckProvider | undefined);
    check(numberInput: string): Promise<BanCheckResult>;
}
/**
 * Recorded one-call surface: `checkBan(number)` — with the provider
 * port as the optional second argument, for the reason documented at
 * the top of this module.
 */
export declare const checkBan: (number: string, provider?: BanCheckProvider) => Promise<BanCheckResult>;
//# sourceMappingURL=ban-check.d.ts.map